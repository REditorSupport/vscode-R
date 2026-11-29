import { constants as flags, promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { hostname } from 'node:os';
import {
    decodeProject,
    encodeProject,
    PROJECT_ARCHIVE_LIMIT,
    PROJECT_DATA_LIMIT,
    PROJECT_ENTRY_LIMIT,
    PROJECT_FILE_LIMIT,
    type ProjectTree,
    validateProjectPath,
    validateProjectTree,
} from '../webr/projectArchive';

// proper-lockfile uses mkdir + heartbeat across processes, including remote filesystems.
// The detached agent and extension hosts must participate in the same lock protocol.
const { lock, check: isLocked } = require('proper-lockfile') as {
    check(this: void, path: string, options: { realpath: false; stale: number }): Promise<boolean>;
    lock(
        this: void,
        path: string,
        options: {
            realpath: false;
            stale: number;
            retries: {
                retries: number;
                factor: number;
                minTimeout: number;
                maxTimeout: number;
            };
            onCompromised: (error: Error) => void;
        },
    ): Promise<() => Promise<void>>;
};

export function sha256(bytes: Uint8Array | string): string {
    return createHash('sha256').update(bytes).digest('hex');
}
function missing(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

const lockStaleMs = 15000;
function lockPath(file: string, purpose: string): string {
    const name = '.vscode-r-webr-' + sha256(path.basename(file)).slice(0, 32) + '-' + purpose;
    return path.join(path.dirname(file), name);
}
async function lease(
    file: string,
    purpose: string,
    compromised: (error: Error) => void,
    wait: boolean,
) {
    // Each purpose must also have its own process-local key in proper-lockfile.
    return lock(lockPath(file, purpose), {
        realpath: false,
        stale: lockStaleMs,
        retries: { retries: wait ? 90 : 0, factor: 1.2, minTimeout: 35, maxTimeout: 350 },
        onCompromised: compromised,
    });
}

/** The archive path is canonical on the R host and shared by aliases and VS Code profiles. */
export async function withProjectLock<T>(
    file: string,
    purpose: string,
    callback: (check: () => void) => Promise<T>,
): Promise<T> {
    let lost: Error | undefined;
    const release = await lease(
        file,
        purpose,
        (error) => {
            lost = error;
        },
        true,
    );
    try {
        return await callback(() => {
            if (lost) {
                throw lost;
            }
        });
    } finally {
        if (!lost) {
            await release();
        }
    }
}

export function ownProjectRuntime(file: string, compromised: (error: Error) => void) {
    return lease(file, 'runtime', compromised, false);
}

async function directoryExists(directory: string): Promise<boolean> {
    try {
        const st = await fs.lstat(directory);
        if (!st.isDirectory()) {
            throw new Error('Invalid webR project working directory: ' + directory);
        }
        return true;
    } catch (error) {
        if (missing(error)) {
            return false;
        }
        throw error;
    }
}

export async function assertProjectWritable(file: string): Promise<void> {
    if (!((await fs.stat(file)).mode & 0o222)) {
        throw Object.assign(new Error('The file is read-only: ' + file), { code: 'EACCES' });
    }
    await fs.access(file, flags.W_OK);
}

async function syncDirectory(directory: string) {
    // Windows permits FlushFileBuffers on files but not on directory handles opened by Node.
    if (process.platform === 'win32') {
        return;
    }
    const handle = await fs.open(directory, 'r');
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

export async function atomicFile(
    file: string,
    bytes: Uint8Array | string,
    mode: number,
    beforeRename?: () => Promise<void>,
    temporaryDirectory = path.dirname(file),
) {
    const temp = path.join(temporaryDirectory, '.webrproj-' + randomUUID() + '.tmp');
    const handle = await fs.open(temp, 'wx', mode);
    try {
        try {
            await handle.writeFile(bytes);
            await handle.sync();
        } finally {
            await handle.close();
        }
        await beforeRename?.();
        await fs.rename(temp, file);
        await syncDirectory(path.dirname(file));
    } finally {
        await fs.rm(temp, { force: true });
    }
}

export async function readRegular(file: string, maxBytes: number): Promise<Buffer> {
    const handle = await fs.open(
        file,
        flags.O_RDONLY | (flags.O_NOFOLLOW ?? 0) | (flags.O_NONBLOCK ?? 0),
    );
    try {
        const start = await handle.stat();
        if (!start.isFile() || start.size > maxBytes) {
            throw new Error('Unsupported webR project file or size: ' + file);
        }
        const buffer = Buffer.alloc(start.size);
        let offset = 0;
        while (offset < buffer.byteLength) {
            const { bytesRead } = await handle.read(
                buffer,
                offset,
                buffer.byteLength - offset,
                offset,
            );
            if (!bytesRead) {
                break;
            }
            offset += bytesRead;
        }
        const end = await handle.stat();
        if (offset !== start.size || start.size !== end.size || start.ctimeMs !== end.ctimeMs) {
            throw new Error('The project file changed while it was being read. Retry: ' + file);
        }
        return buffer;
    } finally {
        await handle.close();
    }
}

/** VS Code presents remote files to this extension host as file: URIs. Salt their
 * workspace identities on the host before recording a trusted project locator. */
export async function remoteProjectScope(
    storage: string,
    kind: string,
    host = hostname(),
): Promise<string> {
    await fs.mkdir(storage, { recursive: true, mode: 0o700 });
    const file = path.join(storage, 'webr-project-host-id');
    async function read() {
        try {
            return (await readRegular(file, 64)).toString('utf8');
        } catch (error) {
            if (missing(error)) {
                return undefined;
            }
            throw error;
        }
    }
    const id =
        (await read()) ??
        (await withProjectLock(file, 'identity', async (check) => {
            const existing = await read();
            if (existing !== undefined) {
                return existing;
            }
            const created = randomUUID();
            check();
            await atomicFile(file, created, 0o600);
            return created;
        }));
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) {
        throw new Error('Invalid webR project host identity: ' + file);
    }
    return sha256(JSON.stringify([kind, host, id]));
}

async function snapshot(directory: string): Promise<ProjectTree> {
    const tree: ProjectTree = new Map();
    let total = 0;
    async function visit(parent: string) {
        const folder = path.join(directory, parent);
        if (!(await fs.lstat(folder)).isDirectory()) {
            throw new Error('Invalid directory in the webR project: ' + folder);
        }
        const names = await fs.readdir(folder, { withFileTypes: true });
        for (const entry of names) {
            const name = parent ? parent + '/' + entry.name : entry.name;
            validateProjectPath(name);
            if (tree.size >= PROJECT_ENTRY_LIMIT) {
                throw new Error('Too many entries in the webR project.');
            }
            const file = path.join(directory, name);
            if (entry.isDirectory()) {
                tree.set(name, null);
                await visit(name);
            } else if (entry.isFile()) {
                const data = await readRegular(
                    file,
                    Math.min(PROJECT_FILE_LIMIT, PROJECT_DATA_LIMIT - total),
                );
                total += data.byteLength;
                tree.set(name, data);
            } else {
                throw new Error('The webR project contains a link or special file: ' + name);
            }
        }
    }
    await visit('');
    return tree;
}

function fingerprint(tree: ProjectTree): string {
    const hash = createHash('sha256');
    for (const name of [...tree.keys()].sort()) {
        const bytes = tree.get(name)!;
        hash.update(JSON.stringify([name, bytes?.byteLength ?? null]));
        if (bytes) {
            hash.update(bytes);
        }
    }
    return hash.digest('hex');
}

interface Revision {
    archive: string;
    tree: string;
}

/** Durable checkout shared by the desktop worker and its editors. Only user project files are mounted. */
export class DesktopProjectStorage {
    public readonly directory: string;
    private readonly state: string;

    constructor(
        readonly bundle: string,
        readonly cache: string,
    ) {
        this.directory = path.join(cache, 'files');
        this.state = path.join(cache, 'revision.json');
    }

    static async forBundle(file: string, storage: string): Promise<DesktopProjectStorage> {
        const bundle = await fs.realpath(file);
        return new DesktopProjectStorage(
            bundle,
            path.join(storage, 'webr-projects', sha256(bundle)),
        );
    }

    private readArchive() {
        return readRegular(this.bundle, PROJECT_ARCHIVE_LIMIT);
    }
    private async revision(digest: string): Promise<Revision> {
        const saved = JSON.parse(await fs.readFile(this.state, 'utf8')) as Revision & {
            next?: Revision;
        };
        // A crash can leave the new archive on disk before its revision was finalized.
        return saved.next?.archive === digest
            ? saved.next
            : { archive: saved.archive, tree: saved.tree };
    }
    private async record(archive: string, tree: string) {
        await atomicFile(this.state, JSON.stringify({ archive, tree }), 0o600);
    }
    private conflict(): Error {
        return new Error(
            'The .webrproj file changed outside this session. Your working files are preserved in ' +
                this.directory +
                '. Stop the live session and reopen the project. If both copies changed, recover those files before replacing the archive.',
        );
    }

    async prepare(startingRuntime = false): Promise<void> {
        await fs.mkdir(this.cache, { recursive: true, mode: 0o700 });
        await withProjectLock(this.bundle, 'save', async (check) => {
            const archive = await this.readArchive();
            const digest = sha256(archive);
            let state: Revision | undefined;
            try {
                state = await this.revision(digest);
            } catch (error) {
                if (!missing(error)) {
                    throw error;
                }
            }
            const previous = path.join(this.cache, 'previous');
            // The backup closes the small crash window between renaming the old checkout and
            // publishing its replacement. A missing entry inside a live tree must still fail.
            let exists = await directoryExists(this.directory);
            if (
                !startingRuntime &&
                (await isLocked(lockPath(this.bundle, 'runtime'), {
                    realpath: false,
                    stale: lockStaleMs,
                }))
            ) {
                if (!exists || !state) {
                    throw new Error(
                        'This bundle has a running webR session. Reconnect using its original session registry or stop it before opening a new checkout.',
                    );
                }
                if (state.archive !== digest) {
                    throw this.conflict();
                }
                // NODEFS still points at this physical tree. Its uncommitted files may
                // belong to a cell that is running with no editor attached.
                return;
            }
            if (!exists && (await directoryExists(previous))) {
                await fs.rename(previous, this.directory);
                exists = true;
            }
            const current = exists ? await snapshot(this.directory) : undefined;
            if (current && state?.archive === digest) {
                // A process may have died after changing the checkout but before checkpointing it.
                const signature = fingerprint(current);
                if (signature !== state.tree) {
                    await this.publish(current, signature, state, check);
                }
                return;
            }
            const incoming = await decodeProject(archive);
            const signature = fingerprint(incoming);
            if (current && fingerprint(current) === signature) {
                await this.record(digest, signature);
                return;
            }
            if (current && (!state || fingerprint(current) !== state.tree)) {
                throw this.conflict();
            }
            const staging = await fs.mkdtemp(path.join(this.cache, 'import-'));
            try {
                for (const [name, bytes] of incoming) {
                    const item = path.join(staging, name);
                    await fs.mkdir(bytes === null ? item : path.dirname(item), {
                        recursive: true,
                        mode: 0o700,
                    });
                    if (bytes !== null) {
                        await fs.writeFile(item, bytes, { flag: 'wx', mode: 0o600 });
                    }
                }
                check();
                await fs.rm(previous, { recursive: true, force: true });
                if (current) {
                    await fs.rename(this.directory, previous);
                }
                await fs.rename(staging, this.directory);
                await this.record(digest, signature);
                await fs.rm(previous, { recursive: true, force: true });
            } finally {
                await fs.rm(staging, { recursive: true, force: true });
            }
        });
    }

    private async publish(
        tree: ProjectTree,
        signature: string,
        previous: Revision,
        check: () => void,
    ) {
        const bytes = await encodeProject(tree);
        const next: Revision = { archive: sha256(bytes), tree: signature };
        await assertProjectWritable(this.bundle);
        const mode = (await fs.stat(this.bundle)).mode & 0o777;
        await atomicFile(this.bundle, bytes, mode, async () => {
            await assertProjectWritable(this.bundle);
            if (sha256(await this.readArchive()) !== previous.archive) {
                throw this.conflict();
            }
            check();
            await atomicFile(this.state, JSON.stringify({ ...previous, next }), 0o600);
            check();
        });
        await this.record(next.archive, next.tree);
    }

    /** A cell checkpoint publishes the whole checkout. An editor operation publishes only the paths it
     * changes, even while a detached calculation has other files half-written on disk. */
    checkpoint(): Promise<void> {
        return this.commit();
    }

    edit(
        apply: () => Promise<void>,
        preview: (next: ProjectTree, working: ReadonlyMap<string, Uint8Array | null>) => void,
    ): Promise<void> {
        return this.commit({ apply, preview });
    }

    private async commit(editor?: {
        apply: () => Promise<void>;
        preview: (next: ProjectTree, working: ReadonlyMap<string, Uint8Array | null>) => void;
    }): Promise<void> {
        await withProjectLock(this.bundle, 'save', async (check) => {
            const original = await this.readArchive();
            const digest = sha256(original);
            let state = await this.revision(digest);
            let published: ProjectTree | undefined;
            if (digest !== state.archive) {
                published = await decodeProject(original);
                const saved = fingerprint(published);
                if (saved !== state.tree && saved !== fingerprint(await snapshot(this.directory))) {
                    throw this.conflict();
                }
                await this.record(digest, saved);
                state = { archive: digest, tree: saved };
            }
            let tree: ProjectTree;
            if (editor) {
                await assertProjectWritable(this.bundle);
                const working = await snapshot(this.directory);
                const candidate = new Map(working);
                editor.preview(candidate, working);
                validateProjectTree(candidate);
                published ??= await decodeProject(original);
                editor.preview(published, working);
                tree = validateProjectTree(published);
                check();
                await editor.apply();
            } else {
                tree = await snapshot(this.directory);
            }
            const signature = fingerprint(tree);
            if (signature !== state.tree) {
                await this.publish(tree, signature, state, check);
            }
        });
    }
}
