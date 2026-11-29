import * as vscode from 'vscode';
import { InteractiveSerializer } from '../interactive/notebook';
import { BrowserSession } from './session';
import type { WebRPackageSource } from '../webr/packageContext';
import { exportFile, importFiles } from './files';
import { BrowserProject } from './project';
import { projectDirectory } from './projectMirror';
import { WEBR_PROJECT_SCHEME, webRProjectAddress, webRProjectKey } from '../webr/projectWorkspace';
import { WEBR_FILE_SCHEME, WebRSessionFiles, sessionFileOwner } from '../webr/sessionFiles';

const notebookType = 'r-interactive';
const filesystemDetail =
    'Files in /workspace, /home/web_user, and /tmp belong to this webR session. Use Import or Export to copy files between it and your VS Code workspace.';

function openTabFor(uri: string): boolean {
    return vscode.window.tabGroups.all.some((group) =>
        group.tabs.some(
            (tab) =>
                tab.input instanceof vscode.TabInputNotebook && tab.input.uri.toString() === uri,
        ),
    );
}

export class BrowserInteractive implements vscode.Disposable {
    private readonly controller = vscode.notebooks.createNotebookController(
        'r-webr',
        notebookType,
        'R (webR)',
    );
    private readonly projects = new Map<string, BrowserProject>();
    private readonly notebookProjects = new Map<vscode.NotebookDocument, BrowserProject>();
    private readonly openingProjects = new Map<BrowserProject, Promise<vscode.NotebookDocument>>();
    private readonly sessions = new Map<vscode.NotebookDocument, BrowserSession>();
    private readonly files: WebRSessionFiles;
    private readonly treeChanges = new vscode.EventEmitter<void>();
    private readonly registrationsByNotebook = new Map<
        vscode.NotebookDocument,
        { id: string; generation: string; registration: vscode.Disposable }
    >();
    private readonly notebookIds = new WeakMap<vscode.NotebookDocument, string>();
    private readonly status = vscode.window.createStatusBarItem(
        'r.webR.session',
        vscode.StatusBarAlignment.Left,
    );
    private readonly packageUpdates = new vscode.EventEmitter<vscode.NotebookDocument>();
    readonly onDidChangePackages = this.packageUpdates.event;
    private readonly fileOwners = new vscode.EventEmitter<void>();
    readonly onDidChangeFileOwners = this.fileOwners.event;
    private readonly registrations: vscode.Disposable[];
    private last?: vscode.NotebookDocument;
    private opening?: Promise<vscode.NotebookDocument>;
    private disposed = false;

    constructor(private readonly context: vscode.ExtensionContext) {
        this.files = new WebRSessionFiles(context.workspaceState);
        this.controller.supportedLanguages = ['r'];
        this.controller.supportsExecutionOrder = true;
        this.controller.description = 'webR (experimental) · R in this browser';
        this.controller.detail = filesystemDetail;
        this.status.name = 'webR Interactive session';
        this.status.command = 'r.interactive.sessionActions';
        this.controller.executeHandler = async (cells, doc) => {
            const session = this.session(doc);
            await session.run(async () => {
                for (const cell of cells) {
                    if (!cell.document.isClosed) {
                        await session.evaluate(cell);
                    }
                }
            });
        };
        this.controller.interruptHandler = (doc) => this.interrupt(doc);
        const messages = vscode.notebooks.createRendererMessaging('r-interactive-renderer');
        this.registrations = [
            this.files,
            this.treeChanges,
            this.fileOwners,
            this.status,
            vscode.window.onDidChangeActiveTextEditor(() => this.updatePresentation()),
            vscode.workspace.onDidOpenNotebookDocument((doc) => {
                if (doc.notebookType === notebookType) {
                    this.updatePresentation();
                }
            }),
            vscode.window.createTreeView('rInteractiveSessions', {
                treeDataProvider: {
                    onDidChangeTreeData: this.treeChanges.event,
                    getChildren: () =>
                        vscode.workspace.notebookDocuments.filter(
                            (doc) =>
                                doc.notebookType === notebookType && openTabFor(doc.uri.toString()),
                        ),
                    getTreeItem: (doc) => this.treeItem(doc),
                },
            }),
            this.packageUpdates,
            messages.onDidReceiveMessage(async ({ editor, message: raw }) => {
                const message = raw as Record<string, unknown> | undefined;
                if (
                    !message ||
                    typeof message !== 'object' ||
                    !['table', 'page', 'list', 'listPage', 'listNavigate', 'listItem'].includes(
                        String(message.action),
                    )
                ) {
                    return;
                }
                const session = this.sessions.get(editor.notebook);
                const reply = {
                    outputId: message.outputId,
                    action: message.action,
                    requestId: message.requestId,
                };
                try {
                    if (!session) {
                        throw new Error(
                            'This webR session has ended. Run the cell again for live controls.',
                        );
                    }
                    const result = await session.viewers.rendererMessage(message);
                    await messages.postMessage({ ...reply, result }, editor);
                } catch (error) {
                    await messages.postMessage({ ...reply, error: String(error) }, editor);
                }
            }),
            this.controller,
            vscode.workspace.registerNotebookSerializer(notebookType, new InteractiveSerializer(), {
                transientOutputs: false,
            }),
            vscode.window.onDidChangeActiveNotebookEditor((editor) => {
                if (editor?.notebook.notebookType === notebookType) {
                    this.last = editor.notebook;
                }
                this.updatePresentation();
            }),
            vscode.workspace.onDidCloseNotebookDocument((doc) => this.forget(doc)),
            vscode.window.tabGroups.onDidChangeTabs((event) => {
                // The web workbench can cache a notebook model after its last tab
                // closes. Release its worker even when didCloseDocument is delayed.
                for (const tab of event.closed) {
                    if (
                        !(tab.input instanceof vscode.TabInputNotebook) ||
                        tab.input.notebookType !== notebookType
                    ) {
                        continue;
                    }
                    const uri = tab.input.uri.toString();
                    if (openTabFor(uri)) {
                        continue;
                    }
                    const doc = vscode.workspace.notebookDocuments.find(
                        (d) => d.uri.toString() === uri,
                    );
                    if (doc) {
                        this.forget(doc);
                    }
                }
            }),
        ];
        this.updatePresentation();
    }

    private notebookLabel(doc: vscode.NotebookDocument): string {
        return (
            this.projectRoot(doc)?.path.split('/').pop() ||
            doc.uri.path.split('/').pop() ||
            doc.uri.toString()
        );
    }

    private fileDetail(doc?: vscode.NotebookDocument): string {
        const project = doc && this.notebookProjects.get(doc);
        if (!project) {
            return filesystemDetail;
        }
        return project.writable
            ? 'Files in /project are saved in the .webrproj archive after each cell. Files elsewhere belong to this browser session.'
            : 'This .webrproj is read-only. Export changes from /project to a writable destination before closing the browser session.';
    }

    private treeItem(doc: vscode.NotebookDocument): vscode.TreeItem {
        const item = new vscode.TreeItem(this.notebookLabel(doc));
        item.id = doc.uri.toString();
        item.iconPath = new vscode.ThemeIcon('notebook');
        item.description = `webR · ${this.sessions.get(doc)?.state ?? 'Ready to start'}`;
        item.tooltip = `webR · ${this.notebookLabel(doc)}\n${this.fileDetail(doc)}`;
        item.contextValue = 'rInteractiveSession.webR';
        item.command = {
            command: 'r.interactive.open',
            title: 'Open webR notebook',
            arguments: [doc],
        };
        return item;
    }

    private updatePresentation(): void {
        if (this.disposed) {
            return;
        }
        this.treeChanges.fire();
        const doc = this.target();
        this.controller.detail = this.fileDetail(doc);
        if (!doc) {
            this.status.hide();
            return;
        }
        const state = this.sessions.get(doc)?.state ?? 'Ready to start';
        this.status.text = `$(notebook) webR: ${this.notebookLabel(doc)} · ${state}`;
        this.status.tooltip = `${this.fileDetail(doc)}\nManage this webR session`;
        this.status.show();
    }

    private forget(doc: vscode.NotebookDocument): void {
        this.stop(doc);
        this.notebookProjects.delete(doc);
        this.fileOwners.fire();
        if (this.last === doc) {
            this.last = undefined;
        }
        this.updatePresentation();
    }

    private target(): vscode.NotebookDocument | undefined {
        const text = vscode.window.activeTextEditor?.document.uri;
        if (text?.scheme === WEBR_FILE_SCHEME || text?.scheme === WEBR_PROJECT_SCHEME) {
            return this.fileNotebook(text);
        }
        const active = vscode.window.activeNotebookEditor?.notebook;
        return active?.notebookType === notebookType
            ? active
            : (this.last ??
                  vscode.workspace.notebookDocuments.find(
                      (d) => d.notebookType === notebookType && openTabFor(d.uri.toString()),
                  ));
    }

    private projectFor(uri: vscode.Uri): BrowserProject | undefined {
        if (uri.scheme !== WEBR_PROJECT_SCHEME) {
            return;
        }
        const project = this.projects.get(webRProjectKey(uri));
        if (
            project &&
            (uri.path === project.root.path || uri.path.startsWith(project.root.path + '/'))
        ) {
            return project;
        }
    }

    projectRoot(doc: vscode.NotebookDocument): vscode.Uri | undefined {
        return this.notebookProjects.get(doc)?.root;
    }

    fileNotebook(uri: vscode.Uri): vscode.NotebookDocument | undefined {
        if (uri.scheme === WEBR_PROJECT_SCHEME) {
            const project = this.projectFor(uri);
            return (
                project && [...this.notebookProjects].find(([, owner]) => owner === project)?.[0]
            );
        }
        const owner = sessionFileOwner(uri);
        if (owner) {
            for (const [doc, current] of this.registrationsByNotebook) {
                if (current.id === owner.id && current.generation === owner.generation) {
                    return doc;
                }
            }
        }
    }

    projectTerminalSession(root: vscode.Uri): { id: string; generation: string } | undefined {
        const doc = this.fileNotebook(root);
        return doc && this.registrationsByNotebook.get(doc);
    }

    fileSelector(doc: vscode.NotebookDocument): string | undefined {
        const current = this.registrationsByNotebook.get(doc);
        return current ? `**/${current.generation}/**` : undefined;
    }

    packageSource(doc: vscode.NotebookDocument): WebRPackageSource {
        // Resolve on every call: the language client may start before R does or
        // remain open while the notebook replaces its execution worker.
        return {
            current: () => this.sessions.get(doc)?.packageContext,
            readArchive: (digest) => {
                const bytes = this.sessions.get(doc)?.readPackageArchive(digest);
                if (!bytes) {
                    return Promise.reject(
                        new Error('The webR package is no longer available in this session.'),
                    );
                }
                return Promise.resolve(bytes);
            },
        };
    }

    private session(doc: vscode.NotebookDocument): BrowserSession {
        if (this.disposed || doc.isClosed) {
            throw new Error('The R Interactive notebook is closed.');
        }
        let session = this.sessions.get(doc);
        if (!session) {
            const id = this.notebookIds.get(doc) ?? crypto.randomUUID();
            this.notebookIds.set(doc, id);
            const generation = crypto.randomUUID();
            session = new BrowserSession(
                this.controller,
                this.context.extensionUri,
                doc,
                () => this.packageUpdates.fire(doc),
                () => this.updatePresentation(),
                () => this.files.refresh(id, generation),
                (path, create) => {
                    const open = () => this.files.open(id, generation, path, create);
                    // A file created by the current R cell appears in Explorer when
                    // the cell settles. Queue its editor request behind that save.
                    return this.projectRoot(doc) && path.startsWith('/project/')
                        ? owner.run(open)
                        : open();
                },
                this.notebookProjects.get(doc),
            );
            const owner = session;
            this.sessions.set(doc, owner);
            const registration = this.files.add({
                id,
                generation,
                label: this.notebookLabel(doc),
                projectUri: this.projectRoot(doc),
                location: doc.uri,
                initialDirectory: this.projectRoot(doc) ? projectDirectory : '/workspace',
                files: () => owner.fileAccess(),
            });
            this.registrationsByNotebook.set(doc, { id, generation, registration });
            this.fileOwners.fire();
            this.updatePresentation();
        }
        return session;
    }

    async startProject(project: BrowserProject): Promise<void> {
        this.projects.set(project.root.toString(), project);
        project.onRelease = () => {
            if (this.projects.get(project.root.toString()) !== project) {
                return;
            }
            this.projects.delete(project.root.toString());
            for (const [doc, owner] of this.notebookProjects) {
                if (owner === project) {
                    this.forget(doc);
                }
            }
        };
        const doc = await this.openProject(project, false);
        await this.session(doc).fileAccess();
    }

    private openProject(
        project: BrowserProject,
        preserveFocus: boolean,
    ): Promise<vscode.NotebookDocument> {
        const pending = this.openingProjects.get(project);
        if (pending) {
            return pending;
        }
        const open = (async () => {
            let doc = this.fileNotebook(project.root);
            if (!doc) {
                const key = 'r.webR.projectNotebook.' + webRProjectAddress(project.root)!.id;
                const saved = this.context.workspaceState.get<string>(key);
                if (saved && openTabFor(saved)) {
                    const restored = await vscode.workspace
                        .openNotebookDocument(vscode.Uri.parse(saved))
                        .then(
                            (value) => value,
                            () => undefined,
                        );
                    if (
                        restored?.notebookType === notebookType &&
                        restored.metadata.rWebRProject === project.root.toString()
                    ) {
                        doc = restored;
                    }
                }
                if (!doc) {
                    const data = new vscode.NotebookData([]);
                    data.metadata = { rWebRProject: project.root.toString() };
                    doc = await vscode.workspace.openNotebookDocument(notebookType, data);
                }
                if (this.projects.get(project.root.toString()) !== project) {
                    throw new Error('The webR project was closed.');
                }
                this.notebookProjects.set(doc, project);
                await this.context.workspaceState.update(key, doc.uri.toString());
                this.fileOwners.fire();
            }
            return this.reveal(doc, preserveFocus);
        })().finally(() => this.openingProjects.delete(project));
        this.openingProjects.set(project, open);
        return open;
    }

    private async reveal(doc: vscode.NotebookDocument, preserveFocus: boolean) {
        if (this.disposed || doc.isClosed) {
            throw new Error('The R Interactive notebook is closed.');
        }
        this.last = doc;
        this.controller.updateNotebookAffinity(doc, vscode.NotebookControllerAffinity.Preferred);
        const visible = vscode.window.visibleNotebookEditors.find(
            (editor) => editor.notebook === doc,
        );
        const editor =
            visible && preserveFocus
                ? visible
                : await vscode.window.showNotebookDocument(doc, {
                      viewColumn:
                          visible?.viewColumn ??
                          (preserveFocus ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active),
                      preserveFocus,
                      ...(this.projectRoot(doc) ? { preview: false } : {}),
                  });
        await vscode.commands.executeCommand('notebook.selectKernel', {
            id: this.controller.id,
            extension: this.context.extension.id,
            notebookEditor: editor,
        });
        this.updatePresentation();
        return doc;
    }

    open(create = false, preserveFocus = false): Promise<vscode.NotebookDocument> {
        const active = vscode.window.activeTextEditor?.document.uri;
        const project = !create && active && this.projectFor(active);
        if (project) {
            return this.openProject(project, preserveFocus);
        }
        if (this.opening) {
            return this.opening;
        }
        const target = create ? undefined : this.target();
        this.opening = (async () => {
            const doc =
                target ??
                (await vscode.workspace.openNotebookDocument(
                    notebookType,
                    new vscode.NotebookData([]),
                ));
            return this.reveal(doc, preserveFocus);
        })().finally(() => {
            this.opening = undefined;
        });
        return this.opening;
    }

    async submit(code: string, source?: vscode.Uri): Promise<void> {
        if (!code.trim()) {
            return;
        }
        const fileOwner =
            source && source.scheme === WEBR_FILE_SCHEME ? this.fileNotebook(source) : undefined;
        if (source?.scheme === WEBR_FILE_SCHEME && !fileOwner) {
            throw new Error(
                'This webR file belongs to a closed session. Open the file from a running webR session.',
            );
        }
        const project = source && this.projectFor(source);
        if (source?.scheme === WEBR_PROJECT_SCHEME && !project) {
            throw new Error(
                'Open the .webrproj workspace to run this file in its project session.',
            );
        }
        const doc = project
            ? await this.openProject(project, true)
            : fileOwner
              ? await this.reveal(fileOwner, true)
              : await this.open(false, true);
        if (fileOwner && source && this.fileNotebook(source) !== fileOwner) {
            throw new Error('The webR session that owns this file has ended.');
        }
        const session = this.session(doc);
        await session.run(async () => {
            const index = doc.cellCount;
            const edit = new vscode.WorkspaceEdit();
            edit.set(doc.uri, [
                vscode.NotebookEdit.insertCells(index, [
                    new vscode.NotebookCellData(vscode.NotebookCellKind.Code, code, 'r'),
                ]),
            ]);
            if (!(await vscode.workspace.applyEdit(edit))) {
                throw new Error('Could not add code to the R Interactive notebook.');
            }
            // The user may edit or move cells while VS Code applies our edit.
            const cell = index < doc.cellCount ? doc.cellAt(index) : undefined;
            if (
                !cell ||
                cell.document.getText().replace(/\r\n/g, '\n') !== code.replace(/\r\n/g, '\n')
            ) {
                throw new Error('The submitted cell changed before it could run.');
            }
            await session.evaluate(cell);
        });
    }

    async showSession(doc?: vscode.NotebookDocument): Promise<vscode.NotebookDocument> {
        return doc?.notebookType === notebookType ? this.reveal(doc, false) : this.open();
    }

    async openFile(path?: string, doc?: vscode.NotebookDocument): Promise<void> {
        const source = vscode.window.activeTextEditor?.document.uri;
        if (!doc && source?.scheme === WEBR_FILE_SCHEME && !this.fileNotebook(source)) {
            throw new Error(
                'This file belongs to a closed webR session. Choose a running notebook to browse its files.',
            );
        }
        const target =
            doc?.notebookType === notebookType
                ? doc
                : (this.target() ?? (await this.open(false, true)));
        this.session(target);
        const owner = this.registrationsByNotebook.get(target)!;
        await this.files.open(owner.id, owner.generation, path);
    }

    async import(uris?: readonly vscode.Uri[]): Promise<void> {
        const files =
            uris ??
            (await vscode.window.showOpenDialog({
                canSelectMany: true,
                openLabel: 'Import into webR',
                defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
            }));
        if (!files?.length) {
            return;
        }
        const doc = await this.open(false, true);
        await this.session(doc).files(
            (runtime) =>
                importFiles(runtime, files, this.projectRoot(doc) ? projectDirectory : undefined),
            true,
        );
    }

    async export(source?: string, destination?: vscode.Uri): Promise<void> {
        const doc = this.target();
        if (!doc) {
            return;
        }
        const name =
            source ??
            (await vscode.window.showInputBox({
                prompt: 'File to export from the webR session directory',
                placeHolder: 'results/model.csv',
            }));
        if (!name) {
            return;
        }
        const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
        const target =
            destination ??
            (await vscode.window.showSaveDialog({
                saveLabel: 'Export from webR',
                defaultUri: folder
                    ? vscode.Uri.joinPath(folder, name.split('/').at(-1) || 'output')
                    : undefined,
            }));
        if (target) {
            await this.session(doc).files((runtime) =>
                exportFile(
                    runtime,
                    name,
                    target,
                    this.projectRoot(doc) ? projectDirectory : undefined,
                ),
            );
        }
    }

    async interrupt(doc = this.target()): Promise<void> {
        if (doc) {
            await this.sessions.get(doc)?.interrupt(() => this.stop(doc));
        }
    }

    stop(doc = this.target()): void {
        if (!doc) {
            return;
        }
        const registered = this.registrationsByNotebook.get(doc);
        if (registered) {
            this.registrationsByNotebook.delete(doc);
            registered.registration.dispose();
            this.fileOwners.fire();
        }
        this.sessions.get(doc)?.dispose();
        this.sessions.delete(doc);
        this.updatePresentation();
    }

    stopAll(): void {
        for (const doc of this.sessions.keys()) {
            this.stop(doc);
        }
    }

    async actions(): Promise<void> {
        const actions = [
            {
                label: 'Open webR Session File…',
                detail: this.fileDetail(this.target()),
                run: () => this.openFile(),
            },
            { label: 'Import files into webR…', run: () => this.import() },
            { label: 'Export a file from webR…', run: () => this.export() },
            { label: 'Interrupt calculation', run: () => this.interrupt() },
            { label: 'Restart webR session', run: () => this.stop() },
        ];
        const selected = await vscode.window.showQuickPick(actions, {
            title: 'R Interactive (webR)',
        });
        await Promise.resolve(selected?.run());
    }

    dispose(): void {
        this.disposed = true;
        this.stopAll();
        this.projects.clear();
        this.notebookProjects.clear();
        for (const entry of this.registrations) {
            entry.dispose();
        }
    }
}
