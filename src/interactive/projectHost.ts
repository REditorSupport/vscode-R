import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { PROJECT_FILE_LIMIT, validateProjectPath } from '../webr/projectArchive';
import type {
    ProjectFileChange,
    ProjectWriteOptions,
    WebRProjectHost,
    WebRProjectVolume,
} from '../webr/projectWorkspace';
import {
    DesktopProjectStorage,
    remoteProjectScope,
    readRegular,
    sha256,
    atomicFile,
    assertProjectWritable,
} from './projectStorage';
import type { InteractiveManager } from './manager';

function fileError(error: unknown): never {
    switch ((error as NodeJS.ErrnoException).code) {
        case 'ENOENT':
            throw vscode.FileSystemError.FileNotFound(String(error));
        case 'EEXIST':
        case 'ENOTEMPTY':
            throw vscode.FileSystemError.FileExists(String(error));
        case 'EISDIR':
            throw vscode.FileSystemError.FileIsADirectory(String(error));
        case 'ENOTDIR':
            throw vscode.FileSystemError.FileNotADirectory(String(error));
        case 'EPERM':
        case 'EACCES':
        case 'ELOOP':
            throw vscode.FileSystemError.NoPermissions(String(error));
        default:
            throw error;
    }
}

class DesktopProjectVolume implements WebRProjectVolume {
    private readonly changes = new vscode.EventEmitter<readonly ProjectFileChange[]>();
    readonly onDidChange = this.changes.event;
    private readonly watcher: vscode.FileSystemWatcher;

    constructor(readonly storage: DesktopProjectStorage) {
        this.watcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern(storage.directory, '**/*'),
        );
        const report = (uri: vscode.Uri, type: vscode.FileChangeType) => {
            const relative = path.relative(storage.directory, uri.fsPath).split(path.sep).join('/');
            if (!relative.startsWith('../') && !path.isAbsolute(relative)) {
                this.changes.fire([{ path: relative, type }]);
            }
        };
        this.watcher.onDidChange((uri) => report(uri, vscode.FileChangeType.Changed));
        this.watcher.onDidCreate((uri) => report(uri, vscode.FileChangeType.Created));
        this.watcher.onDidDelete((uri) => report(uri, vscode.FileChangeType.Deleted));
    }
    dispose() {
        this.watcher.dispose();
        this.changes.dispose();
    }

    /** Validate every component on the actual checkout, since R can create symlinks after import. */
    private async target(name: string, create = false): Promise<string> {
        if (name) {
            validateProjectPath(name);
        }
        let absolute = this.storage.directory;
        for (const part of name ? name.split('/') : []) {
            absolute = path.join(absolute, part);
            try {
                if ((await fs.lstat(absolute)).isSymbolicLink()) {
                    throw vscode.FileSystemError.NoPermissions('Project links cannot be followed.');
                }
            } catch (error) {
                if (create && (error as NodeJS.ErrnoException).code === 'ENOENT') {
                    continue;
                }
                fileError(error);
            }
        }
        return absolute;
    }
    async stat(name: string): Promise<vscode.FileStat> {
        try {
            const st = await fs.lstat(await this.target(name));
            if (!st.isFile() && !st.isDirectory()) {
                throw vscode.FileSystemError.NoPermissions('Unsupported project file: ' + name);
            }
            return {
                type: st.isDirectory() ? vscode.FileType.Directory : vscode.FileType.File,
                mtime: st.mtimeMs,
                ctime: st.ctimeMs,
                size: st.size,
                permissions:
                    st.mode & 0o222 && (await fs.stat(this.storage.bundle)).mode & 0o222
                        ? undefined
                        : vscode.FilePermission.Readonly,
            };
        } catch (e) {
            fileError(e);
        }
    }
    async readDirectory(name: string): Promise<[string, vscode.FileType][]> {
        try {
            const entries = await fs.readdir(await this.target(name), { withFileTypes: true });
            return entries
                .filter((e) => e.isDirectory() || e.isFile())
                .map((e) => [
                    e.name,
                    e.isDirectory() ? vscode.FileType.Directory : vscode.FileType.File,
                ]);
        } catch (e) {
            fileError(e);
        }
    }
    async readFile(name: string): Promise<Uint8Array> {
        try {
            return await readRegular(await this.target(name), PROJECT_FILE_LIMIT);
        } catch (e) {
            fileError(e);
        }
    }
    async writeFile(name: string, bytes: Uint8Array, options: ProjectWriteOptions): Promise<void> {
        if (bytes.byteLength > PROJECT_FILE_LIMIT) {
            throw vscode.FileSystemError.Unavailable('File exceeds the .webrproj size limit.');
        }
        await this.storage
            .edit(
                async () => {
                    const item = await this.target(name, true);
                    const stat = await fs.lstat(item).catch((e) => {
                        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
                            throw e;
                        }
                        return undefined;
                    });
                    if (stat?.isDirectory()) {
                        throw vscode.FileSystemError.FileIsADirectory(name);
                    }
                    const ensureExpected = async () => {
                        if (options.expected === undefined) {
                            return;
                        }
                        const current = await readRegular(item, PROJECT_FILE_LIMIT).catch(
                            (e: unknown) => {
                                if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
                                    return undefined;
                                }
                                throw e;
                            },
                        );
                        if (!current || sha256(current) !== options.expected) {
                            throw vscode.FileSystemError.Unavailable(
                                'The project file changed. Compare or reopen it before saving.',
                            );
                        }
                    };
                    await ensureExpected();
                    if (stat) {
                        await assertProjectWritable(item);
                    }
                    if (!stat && !options.create) {
                        throw vscode.FileSystemError.FileNotFound(name);
                    }
                    if (stat && !options.overwrite) {
                        throw vscode.FileSystemError.FileExists(name);
                    }
                    // Keep interrupted staging files outside the mounted project tree.
                    await atomicFile(
                        item,
                        bytes,
                        stat ? stat.mode & 0o777 : 0o600,
                        ensureExpected,
                        this.storage.cache,
                    );
                },
                (next) => {
                    next.set(name, bytes);
                },
            )
            .catch(fileError);
    }
    async createDirectory(name: string): Promise<void> {
        await this.storage
            .edit(
                async () => {
                    const item = await this.target(name, true);
                    await fs.mkdir(item, { recursive: true, mode: 0o700 });
                },
                (next) => {
                    next.set(name, null);
                },
            )
            .catch(fileError);
    }
    async delete(name: string, options: { recursive: boolean }): Promise<void> {
        if (!name) {
            throw vscode.FileSystemError.NoPermissions('Cannot delete the project root.');
        }
        await this.storage
            .edit(
                async () => {
                    const item = await this.target(name);
                    const st = await fs.lstat(item);
                    if (st.isDirectory() && !options.recursive) {
                        await fs.rmdir(item);
                    } else {
                        await fs.rm(item, { recursive: options.recursive });
                    }
                },
                (next) => {
                    for (const entry of next.keys()) {
                        if (entry === name || entry.startsWith(name + '/')) {
                            next.delete(entry);
                        }
                    }
                },
            )
            .catch(fileError);
    }
    async rename(from: string, to: string, options: { overwrite: boolean }): Promise<void> {
        if (!from || !to || to.startsWith(from + '/') || from.startsWith(to + '/')) {
            throw vscode.FileSystemError.NoPermissions('Invalid project move.');
        }
        if (from === to) {
            await this.target(from);
            return;
        }
        await this.storage
            .edit(
                async () => {
                    const origin = await this.target(from),
                        target = await this.target(to, true);
                    if (!options.overwrite) {
                        try {
                            const existing = await fs.lstat(target);
                            const source = await fs.lstat(origin);
                            // A spelling-only rename on a case-insensitive host names the same entry.
                            if (
                                from.normalize('NFC').toUpperCase() !==
                                    to.normalize('NFC').toUpperCase() ||
                                existing.dev !== source.dev ||
                                existing.ino !== source.ino
                            ) {
                                throw vscode.FileSystemError.FileExists(to);
                            }
                        } catch (error) {
                            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                                throw error;
                            }
                        }
                    }
                    await fs.rename(origin, target);
                },
                (next, working) => {
                    for (const name of next.keys()) {
                        if (
                            name === from ||
                            name.startsWith(from + '/') ||
                            name === to ||
                            name.startsWith(to + '/')
                        ) {
                            next.delete(name);
                        }
                    }
                    // Include the moved entry's actual contents, including new R-created descendants.
                    for (const [name, entry] of working) {
                        if (name === from || name.startsWith(from + '/')) {
                            next.set(to + name.slice(from.length), entry);
                        }
                    }
                },
            )
            .catch(fileError);
    }
}

export function acceptsDesktopProjectSource(
    uri: vscode.Uri,
    remoteName: string | undefined,
    hostUris: readonly vscode.Uri[],
): boolean {
    if (uri.query || uri.fragment || !path.isAbsolute(uri.fsPath)) {
        return false;
    }
    // Remote extension hosts receive their own backing files as file: and client-local files as vscode-local:.
    if (uri.scheme === 'file') {
        return true;
    }
    return (
        uri.scheme === 'vscode-remote' &&
        !!remoteName &&
        !!uri.authority &&
        hostUris.some(
            (other) => other.scheme === 'vscode-remote' && other.authority === uri.authority,
        )
    );
}

export function createDesktopProjectHost(
    context: vscode.ExtensionContext,
    manager: Pick<InteractiveManager, 'root' | 'openProject' | 'projectTerminalSession'>,
): WebRProjectHost {
    const remote = vscode.env.remoteName;
    return {
        ...(remote && { scope: () => remoteProjectScope(context.globalStorageUri.fsPath, remote) }),
        accepts(uri) {
            return acceptsDesktopProjectSource(uri, vscode.env.remoteName, [
                context.extensionUri,
                context.globalStorageUri,
                ...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri),
            ]);
        },
        async open(source) {
            const storage = await DesktopProjectStorage.forBundle(source.fsPath, manager.root);
            await storage.prepare();
            return new DesktopProjectVolume(storage);
        },
        async start(_source, root, volume) {
            await manager.openProject((volume as DesktopProjectVolume).storage, root);
        },
        terminalSession: (root) => manager.projectTerminalSession(root),
    };
}
