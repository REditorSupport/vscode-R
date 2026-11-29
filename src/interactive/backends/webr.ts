import * as path from 'node:path';
import { DesktopProjectStorage, ownProjectRuntime } from '../projectStorage';
import { createWebRFileAccess, type WebRFileAccess } from '../../webr/filesystem';
import { webcrypto } from 'node:crypto';
import { DesktopWebRPackageStore } from '../webRPackageStore';
import { WebRConsole, WebRConsoleEvent } from '../../webr/console';
import { BackendEvent, DispatchNotSentError, InspectionRequest, SessionBackend } from '../backend';
import type { AgentSettings, Submission } from '../protocol';

/** An R runtime managed by the session agent's Node process. */
export class WebRBackend implements SessionBackend {
    readonly ownership = 'managed' as const;
    webRFiles?: WebRFileAccess;
    readonly capabilities = {
        streaming: true,
        webRFiles: true,
        stdin: true,
        debugger: false,
        tables: true,
        viewerInspection: true,
        webRPackageContext: true,
        html: true,
        inspection: false,
        inspectionDeadline: false,
        interrupt: true,
        jgd: false,
        plotResize: false,
        restart: true,
    };
    private readonly listeners = new Set<(event: BackendEvent) => void>();
    private console?: WebRConsole;
    private current?: string;
    private openFiles: { path: string; create: boolean }[] = [];
    private readonly pendingViewers: Record<string, unknown>[] = [];
    private inputId = 0;
    private stopped = false;
    private readonly packages: DesktopWebRPackageStore;
    private webRPackageRevision?: number;
    private packageWarning?: string;
    private project?: DesktopProjectStorage;
    private releaseProject?: () => Promise<void>;
    private projectClosing?: Promise<void>;
    private projectWarning?: string;

    constructor(
        private readonly settings: AgentSettings,
        private readonly baseUrl: string,
    ) {
        this.packages = new DesktopWebRPackageStore(settings.storage, settings.generation);
    }

    onEvent(listener: (event: BackendEvent) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private emit(event: BackendEvent): void {
        for (const listener of this.listeners) {
            listener(event);
        }
    }

    async start(): Promise<void> {
        if (this.settings.projectBundle) {
            const storage = new DesktopProjectStorage(
                this.settings.projectBundle,
                path.dirname(this.settings.directory),
            );
            this.releaseProject = await ownProjectRuntime(storage.bundle, (error) => {
                this.releaseProject = undefined;
                this.project = undefined;
                this.emit({
                    type: 'error',
                    message: 'Lost the webR project writer lock: ' + String(error),
                });
                void this.stop();
            }).catch((error) => {
                throw new Error(
                    'Cannot acquire the webR project session. Reconnect to its existing session on this host or retry after its agent exits. ' +
                        String(error),
                );
            });
            this.project = storage;
            await storage.prepare(true);
        }
        const { ChannelType, WebR } = await import('webr');
        const runtime = new WebR({
            baseUrl: this.baseUrl,
            channelType: ChannelType.SharedArrayBuffer,
            interactive: true,
        });
        const console = new WebRConsole(
            runtime,
            (event) => this.receive(event),
            true,
            (error) => {
                if (error) {
                    this.emit({ type: 'error', message: error.message });
                }
                this.exit();
            },
            webcrypto as Pick<Crypto, 'randomUUID' | 'subtle'>,
        );
        this.console = console;
        try {
            await console.start();
            await runtime.FS.mkdir('/project');
            await runtime.FS.mount('NODEFS', { root: this.settings.directory }, '/project');
            await runtime.evalRVoid('webr::eval_js("globalThis.Module.vscodeRPinFileProject()")');
            await runtime.evalRVoid('base::setwd("/project")');
            this.webRFiles = createWebRFileAccess(runtime);
            const rVersion = await runtime.evalRString('R.version.string');
            await this.publishPackages();
            if (!this.stopped) {
                this.emit({
                    type: 'ready',
                    capabilities: this.capabilities,
                    metadata: { rVersion, webRPackageRevision: this.webRPackageRevision },
                });
            }
        } catch (error) {
            console.close();
            throw error;
        }
    }

    private async publishPackages(): Promise<void> {
        try {
            const revision = await this.packages.publish();
            if (revision !== undefined && !this.stopped) {
                this.webRPackageRevision = revision;
                this.emit({ type: 'metadata', metadata: { webRPackageRevision: revision } });
            }
            this.packageWarning = undefined;
        } catch (error) {
            this.reportPackageWarning(error);
        }
    }

    private reportPackageWarning(error: unknown): void {
        const message = 'Could not publish webR package information: ' + String(error);
        if (!this.stopped && message !== this.packageWarning) {
            this.packageWarning = message;
            this.emit({ type: 'warning', message });
        }
    }

    private receive(event: WebRConsoleEvent): void {
        if (this.stopped) {
            return;
        }
        const executionId = this.current;
        switch (event.type) {
            case 'packageContext':
                try {
                    this.packages.stage(event.context, event.archives);
                } catch (error) {
                    this.reportPackageWarning(error);
                }
                break;
            case 'started':
            case 'stream':
                this.emit({ ...event, executionId });
                break;
            case 'openFile':
                this.openFiles.push({ path: event.path, create: event.create });
                break;
            case 'input':
                this.emit({
                    type: 'input',
                    executionId,
                    data: { inputId: ++this.inputId, prompt: event.prompt },
                });
                break;
            case 'viewer':
                this.pendingViewers.push(event.data);
                // The worker retains at most 64 handles.
                if (this.pendingViewers.length > 64) {
                    this.pendingViewers.shift();
                }
                break;
            case 'display':
                this.emit({ ...event, executionId });
                break;
            case 'widget':
                this.emit({ type: 'widget', files: event.files, executionId });
                break;
            case 'plot':
                this.emit({
                    type: 'display',
                    executionId,
                    data: {
                        kind: 'image',
                        mime: 'image/png',
                        data: Buffer.from(event.png).toString('base64'),
                    },
                });
                break;
        }
    }

    dispatch(submission: Submission, options?: { signal?: AbortSignal }): Promise<void> {
        const console = this.console;
        if (this.stopped || !console) {
            return Promise.reject(new DispatchNotSentError('webR session is closed.'));
        }
        if (this.current) {
            return Promise.reject(
                new DispatchNotSentError('webR is already evaluating a submission.'),
            );
        }
        this.current = submission.id;
        return new Promise((resolve, reject) => {
            let submitted = false;
            void console
                .execute(submission.code, options?.signal, () => {
                    submitted = true;
                    resolve();
                })
                .then(
                    async (state) => {
                        // The next editor request can see packages installed by this cell
                        // as soon as its finished event is visible, including after reconnect.
                        await this.publishPackages();
                        const saved = await this.saveProject(submission.id);
                        this.current = undefined;
                        if (!this.stopped) {
                            this.emit({
                                type: 'finished',
                                executionId: submission.id,
                                state: state === 'success' && !saved ? 'error' : state,
                            });
                            // File operations may now use the idle worker.
                            for (const params of this.openFiles.splice(0)) {
                                this.emit({
                                    type: 'notification',
                                    executionId: submission.id,
                                    method: 'webR/openFile',
                                    params,
                                });
                            }
                            // Open panels after R returns to the prompt so their first requests can run.
                            for (const params of this.pendingViewers.splice(0)) {
                                this.emit({ type: 'notification', method: 'webR/view', params });
                            }
                        }
                    },
                    (error: unknown) => {
                        this.pendingViewers.length = 0;
                        this.current = undefined;
                        if (!submitted) {
                            reject(new DispatchNotSentError(String(error)));
                        } else if (!this.stopped) {
                            this.emit({
                                type: 'unavailable',
                                executionId: submission.id,
                                message: String(error),
                            });
                        }
                    },
                );
        });
    }

    inspect(request: InspectionRequest): Promise<unknown> {
        if (!this.console || this.stopped) {
            return Promise.reject(new Error('webR session is closed.'));
        }
        return this.console.inspect(request.method, request.params);
    }

    replyInput(reply: { value: string }): Promise<void> {
        return Promise.resolve().then(() => {
            if (!this.console) {
                throw new Error('webR session is closed.');
            }
            this.console.replyInput(reply.value);
        });
    }

    replyClientRequest(): Promise<never> {
        return Promise.reject(new Error('webR has no pending editor request.'));
    }

    async interrupt(): Promise<void> {
        await this.console?.interrupt();
    }

    private async saveProject(executionId?: string): Promise<boolean> {
        const project = this.project;
        if (!project) {
            return true;
        }
        try {
            await project.checkpoint();
            this.projectWarning = undefined;
            return true;
        } catch (error) {
            const reason = String(error);
            const location = reason.includes(project.directory)
                ? ''
                : ' Working files: ' + project.directory;
            const message = 'Could not save webR project. ' + reason + location;
            if (executionId) {
                this.emit({ type: 'stream', channel: 'stderr', text: message + '\n', executionId });
            }
            if (message !== this.projectWarning) {
                this.projectWarning = message;
                if (!executionId) {
                    this.emit({ type: 'warning', message });
                }
                process.stderr.write(message + '\n');
            }
            return false;
        }
    }

    private exit(): void {
        if (!this.stopped) {
            this.stopped = true;
            if (this.releaseProject) {
                const release = this.releaseProject;
                this.projectClosing = this.saveProject().then(async () => {
                    await release().catch((error) => process.stderr.write(String(error) + '\n'));
                    this.emit({ type: 'exit' });
                });
            } else {
                this.emit({ type: 'exit' });
            }
        }
    }

    stop(): Promise<void> {
        this.console?.close();
        this.exit();
        return this.projectClosing ?? Promise.resolve();
    }

    async dispose(): Promise<void> {
        this.listeners.clear();
        await this.stop();
    }
}
