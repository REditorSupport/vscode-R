import * as vscode from 'vscode';
import {
    decodeProject,
    encodeProject,
    PROJECT_ARCHIVE_LIMIT,
    validateProjectPath,
} from './projectArchive';
import { WebRFileRevisions } from './fileRevisions';
import { registerWebRProjectTerminal, type WebRProjectTerminalTarget } from './projectTerminal';
import { sessionFileUri } from './sessionFiles';

export const WEBR_PROJECT_SCHEME = 'vscode-r-project';
const editorId = 'r.webRProject';
const extension = '.webrproj';
const sourceKey = 'r.webR.projectSource.v1.';
const digestPattern = /^[0-9a-f]{64}$/;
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
    terminalSession(root: vscode.Uri): { id: string; generation: string } | undefined;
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
    const id = await projectDigest(
        new TextEncoder().encode(
            scope ? JSON.stringify([scope, source.toString()]) : source.toString(),
        ),
    );
    // VS Code uses the authority verbatim as the native virtual-workspace indicator.
    // A colon starts an unescaped URI port, so escape it in POSIX bundle names.
    // Escape literal codicon tokens so they render as filename text in the status bar.
    const label = filename
        // oxlint-disable-next-line no-control-regex
        .replace(/[:\u0000-\u001f\u007f]/g, encodeURIComponent)
        .replace(/\$\([a-z0-9-]+(?:~[a-z]+)?\)/gi, (token) => '\\' + token);
    return vscode.Uri.from({
        scheme: WEBR_PROJECT_SCHEME,
        authority: label,
        path: '/' + id + '/' + name,
    });
}

/** Read both filename-labelled roots and the original SHA-authority URI format. */
export function webRProjectAddress(
    uri: vscode.Uri,
): { id: string; root: vscode.Uri; path: string } | undefined {
    if (
        uri.scheme !== WEBR_PROJECT_SCHEME ||
        uri.query ||
        uri.fragment ||
        !uri.path.startsWith('/')
    ) {
        return;
    }
    const parts = uri.path.slice(1).split('/');
    const legacy = digestPattern.test(uri.authority);
    const id = legacy ? uri.authority : parts.shift();
    const name = parts.shift();
    if (
        !id ||
        !digestPattern.test(id) ||
        !name ||
        (!legacy && !uri.authority.toLowerCase().endsWith(extension))
    ) {
        return;
    }
    const root = uri.with({ path: legacy ? '/' + name : '/' + id + '/' + name });
    return { id, root, path: parts.join('/') };
}

export function webRProjectKey(uri: vscode.Uri): string {
    return webRProjectAddress(uri)?.root.toString() ?? '';
}

function legacyWebRProjectRoot(named: vscode.Uri): vscode.Uri {
    const [, id, name] = named.path.split('/');
    return named.with({ authority: id, path: '/' + name });
}

/** Keep a user's saved multi-root workspace intact when they relocate a legacy bundle. */
export function existingWebRProjectRoot(named: vscode.Uri): vscode.Uri | undefined {
    const folders = vscode.workspace.workspaceFolders;
    const current = folders?.find((folder) => folder.uri.toString() === named.toString());
    if (current || !vscode.workspace.workspaceFile) {
        return current?.uri;
    }
    const legacy = legacyWebRProjectRoot(named).toString();
    return folders?.find((folder) => folder.uri.toString() === legacy)?.uri;
}

function split(uri: vscode.Uri) {
    const address = webRProjectAddress(uri);
    if (!address) {
        throw vscode.FileSystemError.FileNotFound(uri);
    }
    if (address.path) {
        validateProjectPath(address.path);
    }
    return address;
}

interface OpenVolume {
    volume: WebRProjectVolume;
    source: vscode.Uri;
    listener?: vscode.Disposable;
}

/** VS Code selects contributed default profiles from workspace settings. Keep
 * these local to the window, including when the source bundle is read-only. */
async function projectWorkspaceFile(storage: vscode.Uri, root: vscode.Uri): Promise<vscode.Uri> {
    const { id } = split(root);
    const folder = vscode.Uri.joinPath(storage, 'project-workspaces', id);
    // The backing provider may run on a different OS from the source. Use a
    // bounded, portable basename for the private workbench descriptor.
    const stem = root.path.split('/').at(-1)!;
    // oxlint-disable-next-line no-control-regex
    const title = Array.from(stem.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_'))
        .slice(0, 48)
        .join('');
    const file = vscode.Uri.joinPath(folder, 'webR - ' + title + '.code-workspace');
    try {
        await vscode.workspace.fs.stat(file);
        return file; // Preserve any workspace preferences edited since the first open.
    } catch (error) {
        if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) {
            throw error;
        }
    }
    // Uri.toString() folds hostnames to lowercase. Store the original filename
    // explicitly so opening or restoring this workspace preserves its label.
    const folderUri =
        root.scheme +
        '://' +
        encodeURIComponent(root.authority) +
        root.path.split('/').map(encodeURIComponent).join('/');
    const settings: Record<string, unknown> = {};
    for (const platform of ['linux', 'osx', 'windows']) {
        settings['terminal.integrated.defaultProfile.' + platform] = 'webR Project Terminal';
        if (vscode.env.uiKind === vscode.UIKind.Web && !vscode.env.remoteName) {
            // The extension's native R terminal is available only on a process host.
            settings['terminal.integrated.profiles.' + platform] = { 'R Terminal': null };
        }
    }
    const json = JSON.stringify({ folders: [{ uri: folderUri }], settings }, null, 2) + '\n';
    await vscode.workspace.fs.createDirectory(folder);
    try {
        await createProjectFile(file, new TextEncoder().encode(json));
    } catch (error) {
        if (!(error instanceof vscode.FileSystemError && error.code === 'FileExists')) {
            throw error;
        }
    }
    return file;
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
            registerWebRProjectTerminal(() => this.terminal()),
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
        const id = folder && webRProjectAddress(folder.uri)?.id;
        const stored = id && this.context.globalState.get<string>(sourceKey + id);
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
        const key = sourceKey + split(root).id;
        const known = this.context.globalState.get<string>(key) === source.toString();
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
        await this.context.globalState.update(key, source.toString());
        // Closing the launcher prevents restoring its old tab from navigating again.
        panel?.dispose();
        const existing = existingWebRProjectRoot(root);
        if (existing) {
            await this.start(existing);
            return;
        }
        const file = await projectWorkspaceFile(this.context.globalStorageUri, root);
        await vscode.commands.executeCommand('vscode.openFolder', file, { forceReuseWindow: true });
    }

    private async terminal(): Promise<WebRProjectTerminalTarget | undefined> {
        const projects = vscode.workspace.workspaceFolders?.filter(
            (f) => f.uri.scheme === WEBR_PROJECT_SCHEME,
        );
        if (!projects?.length) {
            return;
        }
        const active = vscode.window.activeTextEditor?.document.uri;
        const current = active && vscode.workspace.getWorkspaceFolder(active);
        const folder =
            projects.find((f) => f.uri.toString() === current?.uri.toString()) ??
            (projects.length === 1
                ? projects[0]
                : (
                      await vscode.window.showQuickPick(
                          projects.map((f) => {
                              const source = this.context.globalState.get<string>(
                                  sourceKey + split(f.uri).id,
                              );
                              return {
                                  label: f.name,
                                  detail: source
                                      ? vscode.Uri.parse(source)
                                            .with({ query: '', fragment: '' })
                                            .toString(true)
                                      : f.uri.toString(true),
                                  folder: f,
                              };
                          }),
                          { title: 'Select a webR Project for the Terminal' },
                      )
                  )?.folder);
        if (!folder) {
            throw new vscode.CancellationError();
        }
        const { root } = split(folder.uri);
        let owner = this.host.terminalSession(root);
        if (!owner) {
            await this.start(root);
            owner = this.host.terminalSession(root);
        }
        if (!owner) {
            throw new Error('Reconnect to the webR project session to open its terminal.');
        }
        const { id, generation } = owner;
        const { source } = await this.volume(root);
        return {
            name: source.path.slice(source.path.lastIndexOf('/') + 1),
            resource: (path) =>
                path === '/project'
                    ? root
                    : path.startsWith('/project/')
                      ? vscode.Uri.joinPath(root, path.slice('/project/'.length))
                      : sessionFileUri(id, generation, path),
        };
    }

    private startRoots(
        folders: readonly vscode.WorkspaceFolder[] = vscode.workspace.workspaceFolders ?? [],
    ): void {
        void vscode.commands.executeCommand(
            'setContext',
            'r.hasWebRProject',
            vscode.workspace.workspaceFolders?.some((f) => f.uri.scheme === WEBR_PROJECT_SCHEME) ??
                false,
        );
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
        const root = webRProjectAddress(uri)?.root;
        if (!root) {
            return Promise.reject(vscode.FileSystemError.FileNotFound(uri));
        }
        const key = root.toString();
        let pending = this.starting.get(key);
        if (!pending) {
            pending = this.volume(root)
                .then(({ source, volume }) => {
                    if (!this.closed) {
                        return this.host.start(source, root, volume);
                    }
                })
                .finally(() => this.starting.delete(key));
            this.starting.set(key, pending);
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
        const { id } = split(root);
        const stored = this.context.globalState.get<string>(sourceKey + id);
        if (!stored) {
            throw vscode.FileSystemError.Unavailable(
                'Reopen the original .webrproj file to locate this project.',
            );
        }
        const source = vscode.Uri.parse(stored, true);
        this.checkSource(source);
        const named = await webRProjectRoot(source, await this.host.scope?.());
        const expected = digestPattern.test(root.authority) ? legacyWebRProjectRoot(named) : named;
        if (expected.toString() !== root.toString()) {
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
