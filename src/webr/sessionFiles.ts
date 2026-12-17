import * as vscode from 'vscode';
import type { WebRFileAccess, WebRFileStat } from './filesystem';

export const WEBR_FILE_SCHEME = 'vscode-r-webr';
const baselineKey = 'r.webR.sessionFileBaselines.v1';
const identifier = /^[A-Za-z0-9_-]{1,100}$/;

function validPath(path: string): boolean {
    return (
        path === '/' ||
        (path.startsWith('/') &&
            !path.includes('\\') &&
            !path.includes('\0') &&
            path
                .slice(1)
                .split('/')
                .every((part) => part && part !== '.' && part !== '..'))
    );
}

export function sessionFileUri(id: string, generation: string, file: string): vscode.Uri {
    if (!identifier.test(id) || !identifier.test(generation) || !validPath(file)) {
        throw new Error('Invalid webR session file.');
    }
    return vscode.Uri.from({
        scheme: WEBR_FILE_SCHEME,
        authority: id,
        path: '/' + generation + file,
    });
}

export interface WebRFileOwner {
    id: string;
    generation: string;
    path: string;
}
export function sessionFileOwner(uri: vscode.Uri): WebRFileOwner | undefined {
    if (
        uri.scheme !== WEBR_FILE_SCHEME ||
        !identifier.test(uri.authority) ||
        uri.query ||
        uri.fragment
    ) {
        return;
    }
    const match = /^\/([^/]+)(\/.*)?$/.exec(uri.path);
    if (!match || !identifier.test(match[1]) || !validPath(match[2] ?? '/')) {
        return;
    }
    return { id: uri.authority, generation: match[1], path: match[2] ?? '/' };
}

export interface WebRFileSession {
    id: string;
    generation: string;
    label: string;
    files(): Promise<WebRFileAccess>;
    initialDirectory: string;
    /** The genuine host workspace URI mounted at /project in a desktop agent. */
    projectUri?: vscode.Uri;
    /** Owning notebook or project, for disambiguating similarly named sessions. */
    location?: vscode.Uri;
    onOpen?(uri: vscode.Uri): void;
}

function key(id: string, generation: string): string {
    return id + '/' + generation;
}
function child(directory: string, name: string): string {
    return (directory === '/' ? '' : directory) + '/' + name;
}
function parent(file: string): string {
    return file.slice(0, file.lastIndexOf('/')) || '/';
}

function fileError(error: unknown): Error {
    if (error instanceof vscode.FileSystemError) {
        return error;
    }
    const text = error instanceof Error ? error.message : String(error);
    const match = /WebRFileError\[(\w+)\]: (.*)/s.exec(text);
    if (match) {
        switch (match[1]) {
            case 'FileNotFound':
                return vscode.FileSystemError.FileNotFound(match[2]);
            case 'FileExists':
                return vscode.FileSystemError.FileExists(match[2]);
            case 'FileNotADirectory':
                return vscode.FileSystemError.FileNotADirectory(match[2]);
            case 'FileIsADirectory':
                return vscode.FileSystemError.FileIsADirectory(match[2]);
            case 'NoPermissions':
                return vscode.FileSystemError.NoPermissions(match[2]);
            case 'FileModifiedSince':
                return vscode.FileSystemError.Unavailable(
                    'The file changed in webR. Reopen or compare the current file before saving.',
                );
            case 'Unavailable':
                return vscode.FileSystemError.Unavailable(match[2]);
        }
    }
    return vscode.FileSystemError.Unavailable(text);
}

function fileType(type: 'file' | 'directory'): vscode.FileType {
    return type === 'file' ? vscode.FileType.File : vscode.FileType.Directory;
}

type Choice = vscode.QuickPickItem & { path?: string; action?: 'new' | 'path' };

/** One VS Code file system for all live worker generations in this extension host. */
export class WebRSessionFiles implements vscode.FileSystemProvider, vscode.Disposable {
    private readonly sessions = new Map<string, WebRFileSession>();
    private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    readonly onDidChangeFile = this.changed.event;
    // A read issued by the file service before a TextDocument opens may be a
    // background read or part of restoring a dirty backup. It is provisional
    // until a clean document opens with it, and never authorizes a dirty save.
    private readonly pendingReads = new Map<string, string>();
    private readonly versions = new Map<string, string>();
    private readonly recovered = new Set<string>();
    private readonly pendingReloads = new Map<string, { version: string; text: string }>();
    private savingState = Promise.resolve();
    private readonly observed = new Map<string, string>();
    private readonly watched = new Map<string, { uri: vscode.Uri; count: number }>();
    private readonly queued = new Map<string, vscode.Uri>();
    private refreshing = false;
    /** A desktop host can already be restoring this generation during editor reload. */
    waitForReconnect?: (id: string, generation: string) => Promise<unknown> | undefined;
    private readonly registration: vscode.Disposable;
    private readonly closeListener: vscode.Disposable;

    constructor(private readonly workspaceState?: vscode.Memento) {
        const saved = workspaceState?.get<unknown>(baselineKey);
        if (Array.isArray(saved)) {
            for (const entry of saved as unknown[]) {
                if (
                    !Array.isArray(entry) ||
                    entry.length !== 2 ||
                    typeof entry[0] !== 'string' ||
                    typeof entry[1] !== 'string'
                ) {
                    continue;
                }
                const [id, version] = entry as [string, string];
                if (sessionFileOwner(vscode.Uri.parse(id))) {
                    this.versions.set(id, version);
                    this.recovered.add(id);
                }
            }
        }
        this.registration = vscode.workspace.registerFileSystemProvider(WEBR_FILE_SCHEME, this, {
            isCaseSensitive: true,
        });
        this.closeListener = vscode.Disposable.from(
            vscode.workspace.onDidOpenTextDocument((doc) => {
                if (doc.uri.scheme !== WEBR_FILE_SCHEME) {
                    return;
                }
                const id = doc.uri.toString(),
                    pending = this.pendingReads.get(id);
                if (!doc.isDirty && pending !== undefined && !this.recovered.has(id)) {
                    void this.remember(id, pending);
                }
            }),
            vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
                if (!contentChanges.length || document.uri.scheme !== WEBR_FILE_SCHEME) {
                    return;
                }
                const id = document.uri.toString(),
                    reload = this.pendingReloads.get(id);
                if (reload) {
                    this.pendingReloads.delete(id);
                    if (
                        !document.isDirty &&
                        !this.recovered.has(id) &&
                        document.getText() === reload.text
                    ) {
                        void this.remember(id, reload.version);
                    }
                }
            }),
            vscode.workspace.onDidCloseTextDocument((doc) => {
                if (doc.uri.scheme !== WEBR_FILE_SCHEME || doc.isDirty) {
                    return;
                }
                const id = doc.uri.toString();
                this.pendingReads.delete(id);
                this.pendingReloads.delete(id);
                this.recovered.delete(id);
                void this.remember(id, undefined);
            }),
        );
    }

    /** Store only opaque revisions and generation-qualified URIs in this workspace. */
    private remember(id: string, version: string | undefined): Promise<void> {
        if (this.versions.get(id) === version) {
            return this.savingState;
        }
        if (version === undefined) {
            this.versions.delete(id);
        } else {
            this.versions.set(id, version);
        }
        if (!this.workspaceState) {
            return Promise.resolve();
        }
        const saved = [...this.versions];
        this.savingState = this.savingState
            .then(async () => {
                await this.workspaceState!.update(baselineKey, saved.length ? saved : undefined);
            })
            .catch((error: unknown) => {
                // The live editor still has its baseline. A restored dirty editor
                // lacking a persisted version will fail closed.
                console.error('Could not retain the webR session file revision', error);
            });
        return this.savingState;
    }

    private dirty(id: string): boolean {
        return (
            vscode.workspace.textDocuments.some(
                (doc) => doc.isDirty && doc.uri.toString() === id,
            ) ||
            vscode.window.tabGroups.all.some((group) =>
                group.tabs.some(
                    (tab) =>
                        tab.isDirty &&
                        tab.input instanceof vscode.TabInputText &&
                        tab.input.uri.toString() === id,
                ),
            )
        );
    }

    add(session: WebRFileSession): vscode.Disposable {
        const identity = key(session.id, session.generation);
        this.sessions.set(identity, session);
        this.refresh(session.id, session.generation);
        return new vscode.Disposable(() => {
            if (this.sessions.get(identity) !== session) {
                return;
            }
            this.sessions.delete(identity);
            // Disconnect and extension-host shutdown may both discard this
            // registry before VS Code restores its unsaved document.
            for (const uri of this.observed.keys()) {
                const owner = sessionFileOwner(vscode.Uri.parse(uri));
                if (owner && key(owner.id, owner.generation) === identity) {
                    this.observed.delete(uri);
                }
            }
        });
    }

    private session(owner: WebRFileOwner): WebRFileSession {
        const session = this.sessions.get(key(owner.id, owner.generation));
        if (!session) {
            throw vscode.FileSystemError.Unavailable(
                'This webR session generation is not connected. Reconnect to it to access its files.',
            );
        }
        return session;
    }

    private async access<T>(
        uri: vscode.Uri,
        action: (fs: WebRFileAccess, path: string) => Promise<T>,
    ): Promise<T> {
        const owner = sessionFileOwner(uri);
        if (!owner) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        if (!this.sessions.has(key(owner.id, owner.generation))) {
            await this.waitForReconnect?.(owner.id, owner.generation);
        }
        const session = this.session(owner);
        try {
            return await action(await session.files(), owner.path);
        } catch (error) {
            throw fileError(error);
        }
    }

    async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        const result = await this.access(uri, (fs, path) => fs.stat(path));
        this.observed.set(uri.toString(), result.version);
        return {
            type: fileType(result.type),
            size: result.size,
            mtime: result.mtime,
            ctime: result.ctime,
            permissions: result.readonly ? vscode.FilePermission.Readonly : undefined,
        };
    }

    async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
        return (await this.access(uri, (fs, path) => fs.readDirectory(path))).map(([name, t]) => [
            name,
            fileType(t),
        ]);
    }

    async readFile(uri: vscode.Uri): Promise<Uint8Array> {
        const result = await this.access(uri, (fs, path) => fs.readFile(path));
        const id = uri.toString();
        if (!this.dirty(id)) {
            this.pendingReads.set(id, result.version);
            const doc = vscode.workspace.textDocuments.find((item) => item.uri.toString() === id);
            // A read by another consumer may see newer bytes than a clean
            // editor has received. Never replace a recovered edit baseline.
            if (doc && !this.recovered.has(id)) {
                if (this.versions.get(id) !== result.version) {
                    const text = new TextDecoder().decode(result.bytes);
                    if (doc.getText() === text) {
                        await this.remember(id, result.version);
                    } else {
                        this.pendingReloads.set(id, { version: result.version, text });
                    }
                }
            }
        }
        this.observed.set(id, result.version);
        return result.bytes;
    }

    async writeFile(
        uri: vscode.Uri,
        bytes: Uint8Array,
        options: { create: boolean; overwrite: boolean },
    ): Promise<void> {
        const id = uri.toString();
        const original = this.versions.get(id);
        const dirty = this.dirty(id);
        if (dirty && original === undefined) {
            throw vscode.FileSystemError.Unavailable(
                'Cannot safely overwrite this webR file because the original editor revision is unavailable. Compare with the current session file or use Save As to keep your edits.',
            );
        }
        const before = original ?? this.pendingReads.get(id);
        const existed = before !== undefined || this.observed.has(id) || !options.create;
        const version = await this.access(uri, (fs, path) =>
            fs.writeFile(path, bytes, { ...options, expected: before }),
        );
        this.pendingReads.set(id, version);
        this.recovered.delete(id);
        await this.remember(id, version);
        this.observed.set(id, version);
        this.change(uri, existed ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created);
    }

    async createDirectory(uri: vscode.Uri): Promise<void> {
        await this.access(uri, (fs, path) => fs.createDirectory(path));
        this.change(uri, vscode.FileChangeType.Created);
    }

    async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
        await this.access(uri, (fs, path) => fs.delete(path, options));
        this.pendingReads.delete(uri.toString());
        this.recovered.delete(uri.toString());
        await this.remember(uri.toString(), undefined);
        this.observed.delete(uri.toString());
        this.change(uri, vscode.FileChangeType.Deleted);
    }

    async rename(from: vscode.Uri, to: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        const source = sessionFileOwner(from),
            dest = sessionFileOwner(to);
        if (!source || !dest || source.id !== dest.id || source.generation !== dest.generation) {
            throw vscode.FileSystemError.NoPermissions(
                'Rename is limited to one webR session generation.',
            );
        }
        await this.access(from, (fs, path) => fs.rename(path, dest.path, options));
        this.pendingReads.delete(from.toString());
        this.recovered.delete(from.toString());
        await this.remember(from.toString(), undefined);
        this.observed.delete(from.toString());
        this.change(from, vscode.FileChangeType.Deleted);
        this.change(to, vscode.FileChangeType.Created);
    }

    private change(uri: vscode.Uri, type: vscode.FileChangeType): void {
        const owner = sessionFileOwner(uri)!;
        this.changed.fire([
            { uri, type },
            {
                uri: sessionFileUri(owner.id, owner.generation, parent(owner.path)),
                type: vscode.FileChangeType.Changed,
            },
        ]);
    }

    watch(uri: vscode.Uri): vscode.Disposable {
        const id = uri.toString(),
            entry = this.watched.get(id) ?? { uri, count: 0 };
        entry.count++;
        this.watched.set(id, entry);
        return new vscode.Disposable(() => {
            if (--entry.count === 0) {
                this.watched.delete(id);
                this.observed.delete(id);
            }
        });
    }

    /** R can modify files without going through the provider. Check open files after a cell settles. */
    refresh(id: string, generation: string): void {
        for (const uri of [
            ...vscode.workspace.textDocuments.map((d) => d.uri),
            ...[...this.watched.values()].map((x) => x.uri),
        ]) {
            const owner = sessionFileOwner(uri);
            if (owner?.id === id && owner.generation === generation) {
                this.queued.set(uri.toString(), uri);
            }
        }
        if (!this.refreshing && this.queued.size) {
            void this.refreshFiles();
        }
    }

    private async refreshFiles(): Promise<void> {
        this.refreshing = true;
        try {
            while (this.queued.size) {
                const [id, uri] = this.queued.entries().next().value!;
                this.queued.delete(id);
                const previous = this.observed.get(id);
                try {
                    const current = await this.access(uri, (fs, path) => fs.stat(path));
                    this.observed.set(id, current.version);
                    if (
                        previous !== current.version ||
                        (current.type === 'directory' && this.watched.has(id))
                    ) {
                        this.changed.fire([{ uri, type: vscode.FileChangeType.Changed }]);
                    }
                } catch (error) {
                    if (
                        error instanceof vscode.FileSystemError &&
                        error.code === 'FileNotFound' &&
                        previous
                    ) {
                        this.observed.delete(id);
                        this.changed.fire([{ uri, type: vscode.FileChangeType.Deleted }]);
                    }
                }
            }
        } finally {
            this.refreshing = false;
        }
    }

    async open(id?: string, generation?: string, path?: string, create = false): Promise<void> {
        if (!this.sessions.size) {
            throw new Error('Start a webR Interactive session to open a session file.');
        }
        const selected =
            id && generation
                ? this.session({ id, generation, path: '/' })
                : this.sessions.size === 1
                  ? this.sessions.values().next().value
                  : (
                        await vscode.window.showQuickPick(
                            [...this.sessions.values()].map((session) => ({
                                label: session.label,
                                description: 'webR · ' + session.id.slice(0, 8),
                                detail:
                                    (session.projectUri ?? session.location)?.toString(true) ??
                                    'Generation ' + session.generation.slice(0, 8),
                                session,
                            })),
                            { title: 'Open webR Session File' },
                        )
                    )?.session;
        if (!selected) {
            return;
        }
        let file = path ?? selected.initialDirectory;
        for (;;) {
            const uri = sessionFileUri(selected.id, selected.generation, file);
            if (selected.projectUri && (file === '/project' || file.startsWith('/project/'))) {
                let target = selected.projectUri;
                const segments =
                    file === '/project' ? [] : file.slice('/project/'.length).split('/');
                for (const [index, segment] of segments.entries()) {
                    target = vscode.Uri.joinPath(target, segment);
                    try {
                        if (
                            (await vscode.workspace.fs.stat(target)).type &
                            vscode.FileType.SymbolicLink
                        ) {
                            throw vscode.FileSystemError.NoPermissions(
                                'Open symbolic links through the host workspace.',
                            );
                        }
                    } catch (error) {
                        if (
                            !create ||
                            index !== segments.length - 1 ||
                            !(error instanceof vscode.FileSystemError) ||
                            error.code !== 'FileNotFound'
                        ) {
                            throw error;
                        }
                    }
                }
                try {
                    if ((await vscode.workspace.fs.stat(target)).type & vscode.FileType.Directory) {
                        const choice = await vscode.window.showOpenDialog({
                            defaultUri: target,
                            canSelectMany: false,
                            openLabel: 'Open Project File',
                        });
                        if (!choice?.[0]) {
                            return;
                        }
                        target = choice[0];
                    }
                } catch (error) {
                    if (
                        !create ||
                        !(error instanceof vscode.FileSystemError) ||
                        error.code !== 'FileNotFound'
                    ) {
                        throw error;
                    }
                    // Use normal editor creation for a new file on the actual host.
                    const newFile = new vscode.WorkspaceEdit();
                    newFile.createFile(target, { ignoreIfExists: true });
                    if (!(await vscode.workspace.applyEdit(newFile))) {
                        throw new Error('Could not create the project file.');
                    }
                }
                await vscode.commands.executeCommand('vscode.open', target, {
                    preserveFocus: false,
                });
                selected.onOpen?.(target);
                return;
            }
            let stat: WebRFileStat;
            try {
                stat = await this.access(uri, (fs, p) => fs.stat(p));
            } catch (error) {
                if (
                    !create ||
                    !(error instanceof vscode.FileSystemError) ||
                    error.code !== 'FileNotFound'
                ) {
                    throw error;
                }
                await this.writeFile(uri, new Uint8Array(), { create: true, overwrite: false });
                stat = { type: 'file', size: 0, mtime: 0, ctime: 0, version: '' };
            }
            if (stat.type === 'file') {
                await vscode.commands.executeCommand('vscode.open', uri, { preserveFocus: false });
                selected.onOpen?.(uri);
                return;
            }
            const entries = await this.access(uri, (fs, p) => fs.readDirectory(p));
            const choices: Choice[] = [];
            if (file !== '/') {
                choices.push({ label: '$(arrow-up) ..', path: parent(file) });
            }
            if (file === '/' && selected.projectUri) {
                choices.push({
                    label: '$(folder) project',
                    description: 'Mounted project on the R host',
                    path: '/project',
                });
            }
            for (const [name, type] of entries.sort(([a], [b]) => a.localeCompare(b))) {
                if (file === '/' && name === 'project' && selected.projectUri) {
                    continue;
                }
                choices.push({
                    label: `$(${type === 'directory' ? 'folder' : 'file'}) ${name}`,
                    path: child(file, name),
                });
            }
            if (!stat.readonly) {
                choices.push({ label: '$(new-file) New file…', action: 'new' });
            }
            choices.push({ label: '$(go-to-file) Open by path…', action: 'path' });
            const choice = await vscode.window.showQuickPick(choices, {
                title: `webR: ${selected.label} · ${file}`,
                placeHolder: 'Session files are lost when this webR generation stops.',
            });
            if (!choice) {
                return;
            }
            if (choice.path) {
                file = choice.path;
                create = false;
                continue;
            }
            const value = await vscode.window.showInputBox({
                title:
                    choice.action === 'new' ? 'Create webR Session File' : 'Open webR Session File',
                value: file === '/' ? '/' : file + '/',
                validateInput: (input) =>
                    validPath(input) ? undefined : 'Enter an absolute webR path.',
            });
            if (value === undefined) {
                return;
            }
            file = value;
            create = choice.action === 'new';
        }
    }

    dispose(): void {
        this.registration.dispose();
        this.closeListener.dispose();
        this.changed.dispose();
        this.sessions.clear();
        this.watched.clear();
        this.queued.clear();
        this.pendingReads.clear();
        this.pendingReloads.clear();
        this.recovered.clear();
        this.versions.clear();
        this.observed.clear();
    }
}
