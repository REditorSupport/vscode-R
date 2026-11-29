import * as vscode from 'vscode';
import {
    decodeProject,
    encodeProject,
    PROJECT_ARCHIVE_LIMIT,
    type ProjectTree,
    validateProjectPath,
} from '../webr/projectArchive';
import { createProjectFile, projectDigest, type WebRProjectVolume } from '../webr/projectWorkspace';

export function sameEntry(
    a: Uint8Array | null | undefined,
    b: Uint8Array | null | undefined,
): boolean {
    return (
        a === b ||
        (a instanceof Uint8Array &&
            b instanceof Uint8Array &&
            a.length === b.length &&
            a.every((byte, index) => byte === b[index]))
    );
}

function parent(path: string): string {
    return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

function requireDirectory(tree: ProjectTree, path: string): void {
    if (!path || tree.get(path) === null) {
        return;
    }
    if (!tree.has(path)) {
        throw vscode.FileSystemError.FileNotFound(path);
    }
    throw vscode.FileSystemError.FileNotADirectory(path);
}

function remove(tree: ProjectTree, path: string, recursive: boolean): void {
    const children = [...tree.keys()].filter((name) => name.startsWith(path + '/'));
    if (!recursive && children.length) {
        throw vscode.FileSystemError.NoPermissions('The directory is not empty.');
    }
    children.forEach((name) => tree.delete(name));
    tree.delete(path);
}

// Web extension hosts run in dedicated workers. A Web Lock serializes the last
// revision check and replacement across workbench tabs sharing the same storage.
interface BrowserLocks {
    request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}
function locks(): BrowserLocks | undefined {
    return (globalThis.navigator as Navigator & { locks?: BrowserLocks }).locks;
}

export async function createBrowserProject(source: vscode.Uri, bytes: Uint8Array): Promise<void> {
    if (source.scheme !== 'file') {
        return createProjectFile(source, bytes);
    }
    const lock = locks();
    if (!lock) {
        throw vscode.FileSystemError.NoPermissions(
            'Creating browser projects requires a secure browser with Web Locks.',
        );
    }
    await lock.request('vscode-R.webrproj:' + source.toString(), async () => {
        // The browser's save picker creates the selected file and grants a
        // handle to it. A neighboring temp file need not be accessible.
        try {
            const target = await vscode.workspace.fs.stat(source);
            if (target.type !== vscode.FileType.File || target.size !== 0) {
                throw vscode.FileSystemError.FileExists('Choose a new or empty .webrproj file.');
            }
        } catch (error) {
            if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') {
                throw error;
            }
        }
        await vscode.workspace.fs.writeFile(source, bytes);
        const saved = await vscode.workspace.fs.readFile(source);
        if (!sameEntry(saved, bytes)) {
            throw vscode.FileSystemError.Unavailable(
                'The browser could not verify the newly created .webrproj.',
            );
        }
    });
}

export class BrowserProject implements WebRProjectVolume {
    private readonly changed = new vscode.EventEmitter<
        { path: string; type: vscode.FileChangeType }[]
    >();
    readonly onDidChange = this.changed.event;
    private readonly mtimes = new Map<string, number>();
    private revisionTime = Date.now();
    private queue = Promise.resolve();
    private disposed = false;
    onRelease?: () => void;

    private constructor(
        readonly source: vscode.Uri,
        readonly root: vscode.Uri,
        private contents: ProjectTree,
        private digest: string,
        private readonly readOnly: boolean,
    ) {}

    static async open(source: vscode.Uri, root: vscode.Uri): Promise<BrowserProject> {
        const stat = await vscode.workspace.fs.stat(source);
        if (!(stat.type & vscode.FileType.File) || stat.size > PROJECT_ARCHIVE_LIMIT) {
            throw vscode.FileSystemError.Unavailable('Select a supported .webrproj archive.');
        }
        const bytes = await vscode.workspace.fs.readFile(source);
        return new BrowserProject(
            source,
            root,
            await decodeProject(bytes),
            await projectDigest(bytes),
            stat.permissions === vscode.FilePermission.Readonly ||
                vscode.workspace.fs.isWritableFileSystem(source.scheme) === false,
        );
    }

    get writable(): boolean {
        return !this.readOnly && !!locks();
    }

    // Each published snapshot is immutable for the entire lifetime of a cell.
    get snapshot(): ReadonlyMap<string, Uint8Array | null> {
        return this.contents;
    }

    stat(path: string): Promise<vscode.FileStat> {
        const entry = path ? this.contents.get(path) : null;
        if (entry === undefined) {
            throw vscode.FileSystemError.FileNotFound(path);
        }
        const mtime = this.mtimes.get(path) ?? 0;
        return Promise.resolve({
            type: entry === null ? vscode.FileType.Directory : vscode.FileType.File,
            ctime: 0,
            mtime,
            size: entry?.length ?? 0,
            permissions: this.writable ? undefined : vscode.FilePermission.Readonly,
        });
    }

    readDirectory(path: string): Promise<[string, vscode.FileType][]> {
        requireDirectory(this.contents, path);
        const children: [string, vscode.FileType][] = [];
        for (const [name, value] of this.contents) {
            if (parent(name) === path) {
                children.push([
                    name.slice(name.lastIndexOf('/') + 1),
                    value === null ? vscode.FileType.Directory : vscode.FileType.File,
                ]);
            }
        }
        return Promise.resolve(children);
    }

    readFile(path: string): Promise<Uint8Array> {
        const value = this.contents.get(path);
        if (value === undefined) {
            throw vscode.FileSystemError.FileNotFound(path);
        }
        if (value === null) {
            throw vscode.FileSystemError.FileIsADirectory(path);
        }
        return Promise.resolve(value.slice());
    }

    writeFile(
        path: string,
        data: Uint8Array,
        options: { create: boolean; overwrite: boolean; expected?: string },
    ): Promise<void> {
        return this.update(async (next) => {
            validateProjectPath(path);
            requireDirectory(next, parent(path));
            const old = next.get(path);
            if (old === null) {
                throw vscode.FileSystemError.FileIsADirectory(path);
            }
            if (
                options.expected !== undefined &&
                (old === undefined || (await projectDigest(old)) !== options.expected)
            ) {
                throw vscode.FileSystemError.Unavailable(
                    'This project file changed since it was read. Reopen or compare it before saving.',
                );
            }
            if (old === undefined && !options.create) {
                throw vscode.FileSystemError.FileNotFound(path);
            }
            if (old !== undefined && !options.overwrite) {
                throw vscode.FileSystemError.FileExists(path);
            }
            next.set(path, data.slice());
        });
    }

    createDirectory(path: string): Promise<void> {
        return this.update((next) => {
            validateProjectPath(path);
            requireDirectory(next, parent(path));
            if (next.has(path) && next.get(path) !== null) {
                throw vscode.FileSystemError.FileExists(path);
            }
            next.set(path, null);
        });
    }

    delete(path: string, options: { recursive: boolean }): Promise<void> {
        return this.update((next) => {
            validateProjectPath(path);
            if (!next.has(path)) {
                throw vscode.FileSystemError.FileNotFound(path);
            }
            remove(next, path, options.recursive);
        });
    }

    rename(from: string, to: string, options: { overwrite: boolean }): Promise<void> {
        return this.update((next) => {
            validateProjectPath(from);
            validateProjectPath(to);
            if (!next.has(from)) {
                throw vscode.FileSystemError.FileNotFound(from);
            }
            if (from === to) {
                return;
            }
            if (to.startsWith(from + '/') || from.startsWith(to + '/')) {
                throw vscode.FileSystemError.NoPermissions('Overlapping project paths.');
            }
            requireDirectory(next, parent(to));
            if (next.has(to)) {
                if (!options.overwrite) {
                    throw vscode.FileSystemError.FileExists(to);
                }
                remove(next, to, false);
            }
            for (const [name, entry] of next) {
                if (name === from || name.startsWith(from + '/')) {
                    next.delete(name);
                    next.set(to + name.slice(from.length), entry);
                }
            }
        });
    }

    // Merge the cell's changes with edits saved while it was running. Conflicts
    // leave the worker intact so the user can export its version.
    async saveCell(
        base: ReadonlyMap<string, Uint8Array | null>,
        files: ProjectTree,
    ): Promise<void> {
        const changed = [...new Set([...base.keys(), ...files.keys()])].filter(
            (path) => !sameEntry(base.get(path), files.get(path)),
        );
        if (!changed.length) {
            return;
        }
        await this.update((next) => {
            for (const path of changed) {
                if (
                    !sameEntry(next.get(path), base.get(path)) &&
                    !sameEntry(next.get(path), files.get(path))
                ) {
                    throw vscode.FileSystemError.Unavailable(
                        'Concurrent edits to ' +
                            path +
                            '. Export the R copy before restarting this webR session.',
                    );
                }
                const entry = files.get(path);
                if (entry === undefined) {
                    next.delete(path);
                } else {
                    next.set(path, entry);
                }
            }
            for (const path of next.keys()) {
                requireDirectory(next, parent(path));
            }
        });
    }

    private update(change: (next: ProjectTree) => Promise<void> | void): Promise<void> {
        const result = this.queue.then(async () => {
            if (this.disposed || !vscode.workspace.isTrusted) {
                throw vscode.FileSystemError.NoPermissions(
                    'Open the project in a trusted workspace.',
                );
            }
            if (this.readOnly) {
                throw vscode.FileSystemError.NoPermissions(
                    'The backing .webrproj is read-only. Use a writable copy to save changes.',
                );
            }
            const lock = locks();
            if (!lock) {
                throw vscode.FileSystemError.NoPermissions(
                    'Saving browser projects requires a secure browser with Web Locks.',
                );
            }
            await lock.request('vscode-R.webrproj:' + this.source.toString(), async () => {
                const next = new Map(this.contents);
                await change(next);
                const events = [...new Set([...next.keys(), ...this.contents.keys()])]
                    .filter((path) => !sameEntry(next.get(path), this.contents.get(path)))
                    .map((path) => ({
                        path,
                        type: !next.has(path)
                            ? vscode.FileChangeType.Deleted
                            : this.contents.has(path)
                              ? vscode.FileChangeType.Changed
                              : vscode.FileChangeType.Created,
                    }));
                if (!events.length) {
                    await this.checkRevision();
                    return;
                }
                const bytes = await encodeProject(next);
                const digest = await projectDigest(bytes);
                await this.replaceArchive(bytes, digest);
                this.contents = next;
                this.digest = digest;
                this.revisionTime = Math.max(Date.now(), this.revisionTime + 1);
                for (const { path } of events) {
                    this.mtimes.set(path, this.revisionTime);
                    this.mtimes.set(parent(path), this.revisionTime);
                }
                this.changed.fire(events);
            });
        });
        this.queue = result.catch(() => {});
        return result;
    }

    private async backingDigest(): Promise<string> {
        const stat = await vscode.workspace.fs.stat(this.source);
        if (stat.size > PROJECT_ARCHIVE_LIMIT) {
            return '';
        }
        return projectDigest(await vscode.workspace.fs.readFile(this.source));
    }

    private async checkRevision(): Promise<void> {
        if (this.disposed) {
            throw vscode.FileSystemError.Unavailable(
                'The project closed before the save finished.',
            );
        }
        if ((await this.backingDigest()) !== this.digest) {
            throw vscode.FileSystemError.Unavailable(
                'The backing .webrproj changed outside this window. Export pending R files, save copies of dirty editors, then reload the window.',
            );
        }
    }

    private async replaceArchive(bytes: Uint8Array, digest: string): Promise<void> {
        if (this.source.scheme === 'file') {
            // In the browser extension, VS Code's file: provider commits a
            // FileSystemWritableFileStream on close(). Opening a single local
            // file grants access to the file handle, but not to sibling files.
            await this.checkRevision();
            await vscode.workspace.fs.writeFile(this.source, bytes);
            return;
        }
        const temp = vscode.Uri.joinPath(
            this.source,
            '..',
            '.webrproj-' + crypto.randomUUID() + '.tmp',
        );
        let preserveTemp = false;
        try {
            await vscode.workspace.fs.writeFile(temp, bytes);
            await this.checkRevision();
            try {
                await vscode.workspace.fs.rename(temp, this.source, { overwrite: true });
            } catch (error) {
                // Some providers replace the destination and then fail cleaning
                // up the source. A committed archive is already safe to use.
                if ((await this.backingDigest().catch(() => '')) !== digest) {
                    preserveTemp = true;
                    throw vscode.FileSystemError.Unavailable(
                        'The provider could not replace this .webrproj. The complete pending archive was staged at ' +
                            temp.toString(true) +
                            '. ' +
                            String(error),
                    );
                }
            }
        } finally {
            if (!preserveTemp) {
                await vscode.workspace.fs.delete(temp).then(undefined, () => {});
            }
        }
    }

    dispose(): void {
        this.disposed = true;
        this.onRelease?.();
        this.changed.dispose();
    }
}
