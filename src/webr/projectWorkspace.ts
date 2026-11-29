import * as vscode from 'vscode';
import {
    decodeProject,
    encodeProject,
    PROJECT_ARCHIVE_LIMIT,
    validateProjectPath,
} from './projectArchive';
import { WebRFileRevisions } from './fileRevisions';

export const WEBR_PROJECT_SCHEME = 'vscode-r-project';
const editorId = 'r.webRProject';
const extension = '.webrproj';
const sourceKey = 'r.webR.projectSource.v1.';
const filters = { 'webR projects': ['webrproj'] };

export type ProjectWriteOptions = { create: boolean; overwrite: boolean; expected?: string };
export type ProjectFileChange = { path: string; type: vscode.FileChangeType };

/** Paths within a volume are relative to its root. The root itself is ''. */
export interface WebRProjectVolume {
    stat(path: string): PromiseLike<vscode.FileStat>;
    readDirectory(path: string): PromiseLike<[string, vscode.FileType][]>;
    readFile(path: string): PromiseLike<Uint8Array>;
    writeFile(path: string, bytes: Uint8Array, options: ProjectWriteOptions): PromiseLike<void>;
    createDirectory(path: string): PromiseLike<void>;
    delete(path: string, options: { recursive: boolean }): PromiseLike<void>;
    rename(from: string, to: string, options: { overwrite: boolean }): PromiseLike<void>;
    onDidChange?: vscode.Event<readonly ProjectFileChange[]>;
    dispose?(): void;
}

export interface WebRProjectHost {
    accepts(source: vscode.Uri): boolean;
    /** Disambiguate agent-side file URIs from different remote machines. */
    scope?(): Promise<string>;
    /** Browser native save pickers can grant access to just the selected file. */
    create?(source: vscode.Uri, bytes: Uint8Array): Promise<void>;
    /** Explorer can resolve files before any execution session has started. */
    open(source: vscode.Uri, root: vscode.Uri): Promise<WebRProjectVolume>;
    start(source: vscode.Uri, root: vscode.Uri, volume: WebRProjectVolume): Promise<void>;
}

/** Publish a complete new bundle without overwriting an existing project. */
export async function createProjectFile(source: vscode.Uri, bytes: Uint8Array): Promise<void> {
    const temp = vscode.Uri.joinPath(source, '..', '.webrproj-' + crypto.randomUUID() + '.tmp');
    try {
        await vscode.workspace.fs.writeFile(temp, bytes);
        await vscode.workspace.fs.rename(temp, source, { overwrite: false });
    } finally {
        await vscode.workspace.fs.delete(temp).then(undefined, () => {});
    }
}

export async function projectDigest(bytes: Uint8Array): Promise<string> {
    const data =
        bytes.buffer instanceof ArrayBuffer
            ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
            : new Uint8Array(bytes);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    return Array.from(hash, (n) => n.toString(16).padStart(2, '0')).join('');
}

export async function webRProjectRoot(source: vscode.Uri, scope?: string): Promise<vscode.Uri> {
    const filename = source.path.slice(source.path.lastIndexOf('/') + 1);
    const stem = filename.slice(0, -extension.length);
    const name = !stem || stem === '.' || stem === '..' ? 'webR project' : stem;
    return vscode.Uri.from({
        scheme: WEBR_PROJECT_SCHEME,
        authority: await projectDigest(
            new TextEncoder().encode(
                scope ? JSON.stringify([scope, source.toString()]) : source.toString(),
            ),
        ),
        path: '/' + name,
    });
}

function split(uri: vscode.Uri): { root: vscode.Uri; path: string } {
    if (
        uri.scheme !== WEBR_PROJECT_SCHEME ||
        !/^[0-9a-f]{64}$/.test(uri.authority) ||
        !uri.path.startsWith('/') ||
        uri.query ||
        uri.fragment
    ) {
        throw vscode.FileSystemError.FileNotFound(uri);
    }
    const [, name, ...parts] = uri.path.split('/');
    const path = parts.join('/');
    if (!name) {
        throw vscode.FileSystemError.FileNotFound(uri);
    }
    if (path) {
        validateProjectPath(path);
    }
    return { root: uri.with({ path: '/' + name }), path };
}

interface OpenVolume {
    volume: WebRProjectVolume;
    source: vscode.Uri;
    listener?: vscode.Disposable;
}

/** Maps each stable workspace URI back to the bundle the user actually opened. */
class ProjectWorkspace implements vscode.FileSystemProvider, vscode.Disposable {
    private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    readonly onDidChangeFile = this.changes.event;
    private readonly volumes = new Map<string, Promise<OpenVolume>>();
    private readonly starting = new Map<string, Promise<void>>();
    private readonly revisions: WebRFileRevisions;
    private readonly subscriptions: vscode.Disposable[] = [];
    private closed = false;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly host: WebRProjectHost,
    ) {
        this.revisions = new WebRFileRevisions(
            context.workspaceState,
            'r.webR.projectFileBaselines.v1',
            (uri) => uri.scheme === WEBR_PROJECT_SCHEME,
        );
        this.subscriptions.push(
            vscode.workspace.registerFileSystemProvider(WEBR_PROJECT_SCHEME, this, {
                isCaseSensitive: true,
            }),
            vscode.window.registerCustomEditorProvider(editorId, {
                openCustomDocument: (uri: vscode.Uri) => ({ uri, dispose() {} }),
                resolveCustomEditor: async (
                    document: vscode.CustomDocument,
                    panel: vscode.WebviewPanel,
                ) => {
                    try {
                        await this.openProject(document.uri, panel);
                    } catch (error) {
                        panel.dispose();
                        void vscode.window.showErrorMessage(String(error));
                    }
                },
            }),
            vscode.commands.registerCommand('r.webR.openProject', async (uri?: vscode.Uri) => {
                const source =
                    uri ??
                    (
                        await vscode.window.showOpenDialog({
                            filters,
                            defaultUri: this.backingDirectory(),
                            canSelectMany: false,
                            canSelectFiles: true,
                            openLabel: 'Open webR Project',
                        })
                    )?.[0];
                if (source) {
                    await this.openProject(source);
                }
            }),
            vscode.commands.registerCommand('r.webR.newProject', async () => {
                const parent =
                    this.backingDirectory() ?? vscode.workspace.workspaceFolders?.[0]?.uri;
                const browserFilePicker =
                    vscode.env.uiKind === vscode.UIKind.Web && !vscode.env.remoteName;
                const file = await vscode.window.showSaveDialog({
                    filters,
                    defaultUri: parent
                        ? vscode.Uri.joinPath(parent, 'Untitled.webrproj')
                        : browserFilePicker
                          ? vscode.Uri.file('/Untitled.webrproj')
                          : undefined,
                    saveLabel: 'Create webR Project',
                });
                if (!file) {
                    return;
                }
                if (
                    browserFilePicker &&
                    file.scheme === 'file' &&
                    !file.path.toLowerCase().endsWith(extension)
                ) {
                    throw new Error(
                        'Choose a filename ending in .webrproj in the browser save dialog.',
                    );
                }
                const source = file.path.toLowerCase().endsWith(extension)
                    ? file
                    : file.with({ path: file.path + extension });
                this.checkSource(source);
                const bytes = await encodeProject(new Map());
                if (host.create) {
                    await host.create(source, bytes);
                } else {
                    await createProjectFile(source, bytes);
                }
                await this.openProject(source, undefined, true);
            }),
            vscode.workspace.onDidGrantWorkspaceTrust(() => this.startRoots()),
            vscode.workspace.onDidChangeWorkspaceFolders((event) => this.startRoots(event.added)),
        );
        this.startRoots();
    }

    /** From a bundle root, the picker should offer its host directory for the next bundle. */
    private backingDirectory(): vscode.Uri | undefined {
        const folder = vscode.workspace.workspaceFolders?.find(
            (f) => f.uri.scheme === WEBR_PROJECT_SCHEME,
        );
        const stored =
            folder && this.context.globalState.get<string>(sourceKey + folder.uri.authority);
        return stored ? vscode.Uri.joinPath(vscode.Uri.parse(stored, true), '..') : undefined;
    }

    private checkSource(uri: vscode.Uri): void {
        if (
            uri.scheme === WEBR_PROJECT_SCHEME ||
            uri.scheme === 'vscode-r-webr' ||
            !uri.path.toLowerCase().endsWith(extension) ||
            !this.host.accepts(uri)
        ) {
            throw vscode.FileSystemError.Unavailable(
                'Choose a .webrproj file on a filesystem accessible to this VS Code host.',
            );
        }
    }

    private async openProject(
        source: vscode.Uri,
        panel?: vscode.WebviewPanel,
        created = false,
    ): Promise<void> {
        this.checkSource(source);
        const root = await webRProjectRoot(source, await this.host.scope?.());
        // Reject invalid input before replacing the current workspace. Do not take a
        // writer lock or start an R process in this outgoing extension host.
        const stat = await vscode.workspace.fs.stat(source);
        if (!(stat.type & vscode.FileType.File) || stat.size > PROJECT_ARCHIVE_LIMIT) {
            throw new Error('This file is not a supported webR project archive.');
        }
        await decodeProject(await vscode.workspace.fs.readFile(source));
        // VS Code can implicitly trust virtual filesystems. Establish trust in
        // the original file before exposing its workspace settings to extensions.
        const known =
            this.context.globalState.get<string>(sourceKey + root.authority) === source.toString();
        const insideTrustedFolder =
            vscode.workspace.isTrusted && !!vscode.workspace.getWorkspaceFolder(source);
        if (
            !created &&
            !known &&
            !insideTrustedFolder &&
            vscode.workspace.getConfiguration('security.workspace.trust').get('enabled', true)
        ) {
            const allow = 'Trust Project and Open';
            const choice = await vscode.window.showWarningMessage(
                `Do you trust the authors of ${source.path.slice(source.path.lastIndexOf('/') + 1)}?`,
                {
                    modal: true,
                    detail: 'Opening this file as a workspace applies its workspace settings, activates extensions, and starts R Interactive.',
                },
                allow,
            );
            if (choice !== allow) {
                panel?.dispose();
                return;
            }
        }
        await this.context.globalState.update(sourceKey + root.authority, source.toString());
        // Closing the launcher prevents restoring its old tab from navigating again.
        panel?.dispose();
        if (
            vscode.workspace.workspaceFolders?.some(
                (folder) => folder.uri.toString() === root.toString(),
            )
        ) {
            await this.start(root);
            return;
        }
        await vscode.commands.executeCommand('vscode.openFolder', root, { forceReuseWindow: true });
    }

    private startRoots(
        folders: readonly vscode.WorkspaceFolder[] = vscode.workspace.workspaceFolders ?? [],
    ): void {
        for (const { uri } of folders) {
            if (uri.scheme === WEBR_PROJECT_SCHEME && vscode.workspace.isTrusted) {
                void this.start(uri).catch((error) => {
                    if (!this.closed) {
                        void vscode.window.showErrorMessage(
                            `Cannot start the webR project. ${String(error)}`,
                        );
                    }
                });
            }
        }
    }

    private start(uri: vscode.Uri): Promise<void> {
        if (!vscode.workspace.isTrusted) {
            return Promise.reject(new Error('Trust this workspace before starting R Interactive.'));
        }
        const { root } = split(uri);
        let pending = this.starting.get(root.authority);
        if (!pending) {
            pending = this.volume(root)
                .then(({ source, volume }) => {
                    if (!this.closed) {
                        return this.host.start(source, root, volume);
                    }
                })
                .finally(() => this.starting.delete(root.authority));
            this.starting.set(root.authority, pending);
        }
        return pending;
    }

    private volume(root: vscode.Uri): Promise<OpenVolume> {
        const id = root.toString();
        let pending = this.volumes.get(id);
        if (!pending) {
            pending = this.load(root).catch((error) => {
                this.volumes.delete(id);
                throw error;
            });
            this.volumes.set(id, pending);
        }
        return pending;
    }

    private async load(root: vscode.Uri): Promise<OpenVolume> {
        const stored = this.context.globalState.get<string>(sourceKey + root.authority);
        if (!stored) {
            throw vscode.FileSystemError.Unavailable(
                'Reopen the original .webrproj file to locate this project.',
            );
        }
        const source = vscode.Uri.parse(stored, true);
        this.checkSource(source);
        if (
            (await webRProjectRoot(source, await this.host.scope?.())).toString() !==
            root.toString()
        ) {
            throw vscode.FileSystemError.FileNotFound(root);
        }
        const volume = await this.host.open(source, root);
        const listener = volume.onDidChange?.((items) => {
            this.changes.fire(
                items.map(({ type, path }) => ({
                    type,
                    uri: path ? vscode.Uri.joinPath(root, path) : root,
                })),
            );
        });
        return { source, volume, listener };
    }

    private async target(uri: vscode.Uri, mutation = false) {
        const { root, path } = split(uri);
        if (mutation && (!path || !vscode.workspace.isTrusted)) {
            throw vscode.FileSystemError.NoPermissions(uri);
        }
        return { volume: (await this.volume(root)).volume, path };
    }

    watch(): vscode.Disposable {
        return new vscode.Disposable(() => {});
    }
    async stat(uri: vscode.Uri) {
        const { volume, path } = await this.target(uri);
        return volume.stat(path);
    }
    async readDirectory(uri: vscode.Uri) {
        const { volume, path } = await this.target(uri);
        return volume.readDirectory(path);
    }
    async readFile(uri: vscode.Uri) {
        const { volume, path } = await this.target(uri);
        const bytes = await volume.readFile(path);
        await this.revisions.read(uri, bytes, await projectDigest(bytes));
        return bytes;
    }
    private changed(uri: vscode.Uri, type: vscode.FileChangeType): void {
        this.changes.fire([
            { uri, type },
            { uri: vscode.Uri.joinPath(uri, '..'), type: vscode.FileChangeType.Changed },
        ]);
    }
    async writeFile(
        uri: vscode.Uri,
        bytes: Uint8Array,
        options: { create: boolean; overwrite: boolean },
    ) {
        const { volume, path } = await this.target(uri, true);
        const expected = this.revisions.expected(uri);
        await volume.writeFile(path, bytes, { ...options, expected });
        await this.revisions.wrote(uri, await projectDigest(bytes));
        this.changed(
            uri,
            options.create && !options.overwrite
                ? vscode.FileChangeType.Created
                : vscode.FileChangeType.Changed,
        );
    }
    async createDirectory(uri: vscode.Uri) {
        const { volume, path } = await this.target(uri, true);
        await volume.createDirectory(path);
        this.changed(uri, vscode.FileChangeType.Created);
    }
    async delete(uri: vscode.Uri, options: { recursive: boolean }) {
        const { volume, path } = await this.target(uri, true);
        await volume.delete(path, options);
        await this.revisions.forget(uri);
        this.changed(uri, vscode.FileChangeType.Deleted);
    }
    async rename(from: vscode.Uri, to: vscode.Uri, options: { overwrite: boolean }) {
        const { root, path } = split(to);
        if (!path || root.toString() !== split(from).root.toString()) {
            throw vscode.FileSystemError.NoPermissions(to);
        }
        const source = await this.target(from, true);
        await source.volume.rename(source.path, path, options);
        await this.revisions.forget(from);
        this.changed(from, vscode.FileChangeType.Deleted);
        this.changed(to, vscode.FileChangeType.Created);
    }
    dispose(): void {
        this.closed = true;
        for (const item of this.subscriptions) {
            item.dispose();
        }
        for (const pending of this.volumes.values()) {
            void pending.then(
                ({ volume, listener }) => {
                    listener?.dispose();
                    volume.dispose?.();
                },
                () => {},
            );
        }
        this.volumes.clear();
        this.revisions.dispose();
        this.changes.dispose();
    }
}

export function registerWebRProjects(
    context: vscode.ExtensionContext,
    host: WebRProjectHost,
): vscode.Disposable {
    return new ProjectWorkspace(context, host);
}
