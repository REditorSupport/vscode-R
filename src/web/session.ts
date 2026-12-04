import * as vscode from 'vscode';
import { ChannelType, WebR } from 'webr';
import { OutputQueue } from '../interactive/outputQueue';
import { WebRConsole, type WebRConsoleEvent } from '../webr/console';
import { WEBR_BASE_URL } from '../webr/runtime';
import type { WebRPackageContext } from '../webr/packageContext';
import { sessionDirectory } from './files';
import type { BrowserProject } from './project';
import { ProjectMirror, projectDirectory } from './projectMirror';
import { createWebRFileAccess, type WebRFileAccess } from '../webr/filesystem';
import { BrowserViewers } from './viewers';
import { webRWidgetHtml } from '../webr/widgetHtml';

interface ActiveCell {
    execution: vscode.NotebookCellExecution;
    output: OutputQueue;
    pending: (
        | { type: 'stdout' | 'stderr'; text: string }
        | { type: 'plot'; png: Uint8Array }
        | { type: 'rich'; output: vscode.NotebookCellOutput }
    )[];
    remaining: number;
    truncated: boolean;
    outputError?: unknown;
    input: vscode.CancellationTokenSource;
}

export class BrowserSession implements vscode.Disposable {
    private readonly supportsInterrupt =
        globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined';
    private worker?: {
        runtime: WebR;
        console: WebRConsole;
        ready: Promise<void>;
        files: WebRFileAccess;
        mirror?: ProjectMirror;
    };
    private current?: ActiveCell;
    private queue = Promise.resolve();
    private executionOrder = 0;
    private failed?: Error;
    private readonly outputLimit =
        1024 * 1024 * vscode.workspace.getConfiguration('r').get('interactive.maxOutputSizeMiB', 4);
    private closed = false;
    private packageArchives = new Map<string, Uint8Array<ArrayBuffer>>();
    private packages?: WebRPackageContext;
    private readonly lifetime = new AbortController();

    readonly viewers: BrowserViewers;
    constructor(
        private readonly controller: vscode.NotebookController,
        extension: vscode.Uri,
        doc: vscode.NotebookDocument,
        private readonly packagesChanged: () => void,
        private readonly stateChanged: () => void,
        private readonly filesChanged: () => void,
        private readonly openFile: (path: string, create: boolean) => Promise<void>,
        private readonly project?: BrowserProject,
    ) {
        this.viewers = new BrowserViewers(extension, doc, (method, params) =>
            this.run(async () => {
                const worker = this.worker;
                if (!worker) {
                    throw new Error('This webR viewer is no longer connected.');
                }
                return worker.console.inspect(method, params);
            }),
        );
    }

    async fileAccess(): Promise<WebRFileAccess> {
        const worker = this.getWorker();
        await worker.ready;
        return worker.files;
    }

    get state(): string {
        if (this.closed || this.failed) {
            return 'Stopped';
        }
        if (this.current) {
            return 'Running';
        }
        return this.worker ? 'Ready' : 'Ready to start';
    }

    get packageContext(): WebRPackageContext | undefined {
        return this.packages;
    }

    readPackageArchive(digest: string): Uint8Array<ArrayBuffer> | undefined {
        return this.packageArchives.get(digest);
    }

    private clearPackages(): void {
        this.packageArchives.clear();
        if (this.packages) {
            this.packages = undefined;
            this.packagesChanged();
        }
    }

    // Queue file operations and submissions together. A stopped generation must
    // never execute work against a replacement session or a closed worker.
    run<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.queue.then(() => {
            if (this.closed) {
                throw new Error('This webR session has ended.');
            }
            if (this.failed) {
                throw this.failed;
            }
            return operation();
        });
        this.queue = result.then(
            () => {},
            () => {},
        );
        return result;
    }

    private getWorker() {
        if (this.closed) {
            throw new Error('This webR session has ended.');
        }
        if (!this.worker) {
            const runtime = new WebR({
                baseUrl: WEBR_BASE_URL,
                channelType: this.supportsInterrupt
                    ? ChannelType.SharedArrayBuffer
                    : ChannelType.PostMessage,
            });
            const session = new WebRConsole(
                runtime,
                (event) => this.onEvent(event),
                this.supportsInterrupt,
                (error) => {
                    if (this.closed || this.worker?.console !== session) {
                        return;
                    }
                    this.clearPackages();
                    this.failed = new Error(
                        'The webR worker ended. Restart the session to run more code.',
                        { cause: error },
                    );
                    this.stateChanged();
                },
            );
            const mirror = this.project ? new ProjectMirror(this.project) : undefined;
            const ready = session
                .start()
                .then(async () => {
                    if (mirror) {
                        await mirror.initialize(runtime);
                    } else {
                        await runtime.FS.mkdir(sessionDirectory);
                    }
                    await runtime.evalRVoid('base::setwd(directory)', {
                        env: { directory: mirror ? projectDirectory : sessionDirectory },
                    });
                })
                .catch((error: unknown) => {
                    session.close();
                    if (this.worker?.console === session) {
                        this.clearPackages();
                        this.worker = undefined;
                    }
                    throw error;
                });
            const files = createWebRFileAccess(runtime, (operation) => this.run(operation));
            this.worker = { runtime, console: session, ready, files, mirror };
            void ready.then(
                () => this.stateChanged(),
                () => this.stateChanged(),
            );
        }
        return this.worker;
    }

    async files<T>(operation: (runtime: WebR) => Promise<T>, editing = false): Promise<T> {
        return this.run(async () => {
            const worker = this.getWorker();
            await worker.ready;
            await worker.mirror?.prepare(worker.runtime);
            if (editing) {
                try {
                    return await operation(worker.runtime);
                } finally {
                    await worker.mirror?.settle(worker.runtime);
                }
            }
            return operation(worker.runtime);
        });
    }

    async evaluate(cell: vscode.NotebookCell): Promise<void> {
        // start/clear even if loading fails so the error is visible in its cell.
        const execution = this.controller.createNotebookCellExecution(cell);
        const active: ActiveCell = {
            execution,
            pending: [],
            remaining: this.outputLimit,
            truncated: false,
            input: new vscode.CancellationTokenSource(),
            output: new OutputQueue(
                async () => {
                    const outputs = active.pending.splice(0).map((value) => {
                        if (value.type === 'rich') {
                            return value.output;
                        }
                        const item =
                            value.type === 'plot'
                                ? new vscode.NotebookCellOutputItem(value.png, 'image/png')
                                : value.type === 'stdout'
                                  ? vscode.NotebookCellOutputItem.stdout(value.text)
                                  : vscode.NotebookCellOutputItem.stderr(value.text);
                        return new vscode.NotebookCellOutput([item]);
                    });
                    if (!this.closed && outputs.length) {
                        await execution.appendOutput(outputs);
                    }
                },
                (error) => {
                    active.outputError = error;
                },
            ),
        };
        this.current = active;
        this.stateChanged();
        execution.executionOrder = ++this.executionOrder;
        execution.start(Date.now());
        let success = false;
        try {
            await execution.clearOutput();
            const worker = this.getWorker();
            await worker.ready;
            if (this.closed) {
                return;
            }
            await worker.mirror?.prepare(worker.runtime);
            try {
                const outcome = await worker.console.execute(
                    cell.document.getText(),
                    this.lifetime.signal,
                );
                success = outcome === 'success';
            } finally {
                if (!this.closed && !this.failed) {
                    await worker.mirror?.settle(worker.runtime);
                }
            }
            await active.output.flush();
            if (active.outputError) {
                throw active.outputError;
            }
        } catch (error) {
            success = false;
            await active.output.flush();
            if (!this.closed) {
                await execution.appendOutput(
                    new vscode.NotebookCellOutput([
                        vscode.NotebookCellOutputItem.error(
                            error instanceof Error ? error : new Error(String(error)),
                        ),
                    ]),
                );
            }
        } finally {
            active.output.dispose();
            active.input.cancel();
            active.input.dispose();
            if (this.current === active) {
                this.current = undefined;
                execution.end(success, Date.now());
                this.filesChanged();
                this.stateChanged();
            }
        }
    }

    private onEvent(event: WebRConsoleEvent): void {
        if (event.type === 'openFile') {
            if (!this.closed) {
                void this.openFile(event.path, event.create).catch((error: unknown) => {
                    if (!this.closed) {
                        void vscode.window.showErrorMessage(String(error));
                    }
                });
            }
            return;
        }
        if (event.type === 'packageContext') {
            if (this.closed || this.failed) {
                return;
            }
            // Publish the inventory and its immutable bytes together. A language
            // request can read this snapshot even while the next R cell is busy.
            const retained = new Map<string, Uint8Array<ArrayBuffer>>();
            for (const { archive } of event.context.packages) {
                if (!archive) {
                    continue;
                }
                const bytes = event.archives.get(archive) ?? this.packageArchives.get(archive);
                if (!bytes) {
                    // Keep the last complete generation if an incomplete delta arrives.
                    return;
                }
                retained.set(archive, bytes);
            }
            this.packageArchives = retained;
            this.packages = event.context;
            this.packagesChanged();
            return;
        }
        if (event.type === 'viewer' && !this.closed) {
            const p = event.params;
            const view = vscode.workspace
                .getConfiguration('r')
                .get<Record<string, string>>('session.viewers.viewColumn')?.view;
            if (
                view !== 'Disable' &&
                typeof p.view_id === 'string' &&
                (p.source === 'table' || p.source === 'list')
            ) {
                void this.viewers
                    .openValue(
                        p.source,
                        p.view_id,
                        typeof p.title === 'string' ? p.title : 'R Viewer',
                    )
                    .catch((error: unknown) => {
                        if (!this.closed) {
                            void vscode.window.showErrorMessage(String(error));
                        }
                    });
            }
            return;
        }
        const active = this.current;
        if (!active || this.closed) {
            return;
        }
        if (event.type === 'input') {
            const session = this.worker?.console;
            void vscode.window
                .showInputBox({ prompt: event.prompt, ignoreFocusOut: true }, active.input.token)
                .then((value) => {
                    if (this.current === active && !this.closed) {
                        session?.replyInput(value ?? '');
                    }
                });
        } else if (event.type === 'display' || event.type === 'widget') {
            try {
                const data =
                    event.type === 'display'
                        ? event.data
                        : { kind: 'htmlText', text: webRWidgetHtml(event.files) };
                active.pending.push({ type: 'rich', output: this.viewers.output(data) });
            } catch (error) {
                active.pending.push({
                    type: 'stderr',
                    text: `Unable to display webR output: ${String(error)}\n`,
                });
            }
            active.output.schedule('cell');
        } else if (event.type === 'plot') {
            active.pending.push(event);
            active.output.schedule('cell');
        } else if (event.type === 'stream' && !active.truncated) {
            const bytes = new TextEncoder().encode(event.text);
            let text = event.text;
            if (bytes.length > active.remaining) {
                text = new TextDecoder().decode(bytes.subarray(0, active.remaining), {
                    stream: true,
                });
                active.truncated = true;
            }
            active.remaining -= Math.min(bytes.length, active.remaining);
            const previous = active.pending.at(-1);
            if (previous?.type === event.channel) {
                previous.text += text;
            } else {
                active.pending.push({ type: event.channel, text });
            }
            if (active.truncated) {
                active.pending.push({ type: 'stderr', text: '\n[Console output truncated]\n' });
            }
            active.output.schedule('cell');
        }
    }

    async interrupt(restart: () => void): Promise<void> {
        if (!this.current) {
            return;
        }
        if (this.supportsInterrupt) {
            await this.worker?.console.interrupt();
        } else if (
            (await vscode.window.showWarningMessage(
                'This browser can stop the calculation by restarting webR. Restarting clears objects and imported files.',
                'Restart webR',
            )) === 'Restart webR' &&
            !this.closed
        ) {
            restart();
        }
    }

    dispose(): void {
        this.closed = true;
        this.clearPackages();
        if (this.current) {
            this.current.input.cancel();
            this.current.output.dispose();
            this.current.execution.end(false, Date.now());
            this.current = undefined;
        }
        this.viewers.dispose();
        this.lifetime.abort();
        this.worker?.console.close();
        this.worker = undefined;
    }
}
