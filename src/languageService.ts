'use strict';

import * as os from 'os';
import { basename, dirname } from 'path';
import { URL } from 'url';
import * as fs from 'fs';
import {
    LanguageClient,
    LanguageClientOptions,
    StreamInfo,
    DocumentFilter,
    ErrorAction,
    CloseAction,
    RevealOutputChannelOn,
} from 'vscode-languageclient/node';
import {
    Disposable,
    workspace,
    Uri,
    TextDocument,
    WorkspaceConfiguration,
    LogOutputChannel,
    window,
    WorkspaceFolder,
} from 'vscode';
import {
    config,
    DisposableProcess,
    getRLibPaths,
    resolveRPath,
    promptToInstallRPackage,
    spawnDisposable,
    substituteVariables,
} from './util';
import { extensionContext } from './extension';
import { CommonOptions } from 'child_process';
import { boundSessionForDocument, onDidBindSessionDocument, Session } from './session';
import { SessionSignatureHelpProvider } from './signatureHelp';
import { completionMiddleware } from './completionMiddleware';
import { connectTcpLanguageServer } from './languageServerTransport';
import { CancellableLanguageClient } from './languageServerClient';
import { withRpcCancellation } from './nativeRpc';
import { prepareNodeWebR } from './webr/nodeRuntime';
import { resolveExecutable } from './interactive/executable';
import { WEBR_PROJECT_SCHEME, webRProjectKey } from './webr/projectWorkspace';
import { WEBR_FILE_SCHEME, sessionFileOwner } from './webr/sessionFiles';
import { Message } from 'vscode-jsonrpc';
import { cachedWebRAssets } from './webr/assetCache';
import { createWebRLanguageSession } from './webr/languageSession';
import { createWebRMessageTransports } from './webr/messageTransports';

function isOrdinaryRDocument(document: TextDocument): boolean {
    return (
        (document.uri.scheme === 'file' || document.uri.scheme === 'untitled') &&
        (document.languageId === 'r' || document.languageId === 'rmd')
    );
}

interface ClientOwner {
    session: Session;
    revision: number;
}

function ownerChanged(owner: ClientOwner | undefined, target: Session | undefined): boolean {
    return owner?.session !== target || owner?.revision !== target?.languageEnvironmentRevision;
}

export class LanguageService implements Disposable {
    private readonly clients: Map<string, LanguageClient> = new Map();
    private readonly initSet: Set<string> = new Set();
    private readonly config: WorkspaceConfiguration;
    private readonly outputChannel: LogOutputChannel;
    private readonly pathWarnings = new Set<string>();
    private readonly sessionSignatures = new SessionSignatureHelpProvider();
    private readonly documentStarts = new Map<string, { owner?: ClientOwner; supersede(): void }>();
    private readonly clientUpdates = new Map<string, Promise<void>>();
    private readonly listeners: Disposable[] = [];
    private documentListenersStarted = false;
    private startup: Promise<void>;
    private readonly startupCancellation = new AbortController();
    private readonly startingClients = new Set<CancellableLanguageClient>();
    private readonly stoppingClients = new Set<Promise<void>>();
    private shutdown?: Promise<void>;
    private disposed = false;

    constructor() {
        this.outputChannel = window.createOutputChannel('R Language Server', { log: true });
        this.config = workspace.getConfiguration('r');
        this.startup = this.startWithRetry();
    }

    private async startWithRetry(): Promise<void> {
        try {
            await this.startLanguageService();
        } catch (error) {
            const retry = this.disposed ? '' : ' Open an R document to retry.';
            this.outputChannel.appendLine(
                `Failed to start language server: ${String(error)}.${retry}`,
            );
            if (this.disposed) {
                return;
            }
            const nextDocument = workspace.onDidOpenTextDocument((doc) => {
                if (isOrdinaryRDocument(doc)) {
                    nextDocument.dispose();
                    this.startup = this.startWithRetry();
                }
            });
            this.listeners.push(nextDocument);
        }
    }

    /** Retry the same client so it re-registers its providers and reopens current buffers. */
    private offerWebRRetry(client: CancellableLanguageClient, reason: string): void {
        const key = [...this.clients].find(([, active]) => active === client)?.[0];
        if (!key || this.disposed || client.isRunning()) {
            return;
        }
        client.cancelStartup();
        const generation = client.startupSignal;
        let attempted = false;
        let nextDocument: Disposable | undefined;
        const retry = async () => {
            if (attempted) {
                return;
            }
            attempted = true;
            nextDocument?.dispose();
            if (
                this.disposed ||
                this.clients.get(key) !== client ||
                client.startupSignal !== generation ||
                client.isRunning() ||
                this.initSet.has(key)
            ) {
                return;
            }
            this.startingClients.add(client);
            try {
                await client.start();
            } catch (error) {
                this.offerWebRRetry(client, String(error));
            } finally {
                this.startingClients.delete(client);
            }
        };
        // Per-resource clients already retry on document open. The global client
        // stays registered with the service even when its connection has closed.
        if (key === 'global') {
            nextDocument = workspace.onDidOpenTextDocument((doc) => {
                if (doc.languageId === 'r' || doc.languageId === 'rmd') {
                    void retry();
                }
            });
            this.listeners.push(nextDocument);
        }
        this.outputChannel.appendLine(`The webR language server stopped: ${reason}`);
        void window
            .showErrorMessage(
                'The webR language server stopped. Restart it for open R documents?',
                'Retry',
            )
            .then((action) => {
                if (action === 'Retry') {
                    void retry();
                }
            });
    }

    dispose(): Promise<void> {
        return (this.shutdown ??= this.stopLanguageService());
    }

    private stopClient(client: LanguageClient): Promise<void> {
        return this.trackStop(client.stop());
    }

    /** Track the stop even if the client has already left the service. */
    private trackStop(operation: Promise<void>): Promise<void> {
        const stopping = operation.catch((error: unknown) => {
            this.outputChannel.appendLine(`Failed to stop language server: ${String(error)}`);
        });
        this.stoppingClients.add(stopping);
        void stopping.finally(() => this.stoppingClients.delete(stopping));
        return stopping;
    }

    private stopRegisteredClients(): void {
        for (const client of this.clients.values()) {
            void this.stopClient(client);
        }
        this.clients.clear();
    }

    private spawnServer(
        client: CancellableLanguageClient,
        rPath: string,
        args: readonly string[],
        options: CommonOptions & { cwd: string },
    ): DisposableProcess {
        const childProcess = spawnDisposable(rPath, args, options);
        const pid = childProcess.pid || -1;
        client.outputChannel.appendLine(`R Language Server (${pid}) started`);
        childProcess.stderr.on('data', (chunk: Buffer) => {
            client.outputChannel.appendLine(chunk.toString());
        });
        childProcess.on('exit', (code, signal) => {
            client.outputChannel.appendLine(
                `R Language Server (${pid}) exited ` +
                    (signal ? `from signal ${signal}` : `with exit code ${code || 'null'}`),
            );
            if (this.disposed || client.startupCancelled) {
                return;
            }
            if (code !== 0) {
                if (code === 10) {
                    // languageserver is not installed.
                    void promptToInstallRPackage(
                        'languageserver',
                        'lsp.promptToInstall',
                        options.cwd,
                        'R package {languageserver} is required to enable R language service features such as code completion, function signature, find references, etc. Do you want to install it?',
                        'You may need to reopen an R file to start the language service after the package is installed.',
                    );
                } else {
                    client.outputChannel.show();
                }
            }
            if (client.isRunning()) {
                void client.stop().catch((error: unknown) => {
                    client.outputChannel.appendLine(
                        `Failed to stop language server: ${String(error)}`,
                    );
                });
            }
        });
        return childProcess;
    }

    private async createClient(
        selector: DocumentFilter[],
        cwd: string,
        workspaceFolder: WorkspaceFolder | undefined,
        resource?: Uri,
        target?: Session,
        signal = this.startupCancellation.signal,
    ): Promise<LanguageClient | undefined> {
        let client: CancellableLanguageClient;
        const virtualOnly = selector.every(
            (filter) =>
                'scheme' in filter &&
                (filter.scheme === 'vscode-notebook-cell' ||
                    filter.scheme === 'vscode-interactive-input' ||
                    filter.scheme === WEBR_FILE_SCHEME ||
                    filter.scheme === WEBR_PROJECT_SCHEME),
        );
        // An unrooted server resolves opaque document paths against cwd, which
        // makes languageserver discard cells when the session lives under /tmp.
        // Give virtual documents their actual working directory as the root.
        const syntheticWorkspace = virtualOnly && !workspaceFolder;
        if (syntheticWorkspace) {
            workspaceFolder = { uri: Uri.file(cwd), name: basename(cwd), index: 0 };
        }
        const pathlessNotebook = selector.some(
            (filter) =>
                'scheme' in filter &&
                filter.scheme === 'vscode-notebook-cell' &&
                typeof filter.pattern === 'string' &&
                !fs.existsSync(filter.pattern),
        );

        const resourceConfig = config(resource);
        const debug = this.config.get<boolean>('lsp.debug');
        const useRenvLibPath = this.config.get<boolean>('useRenvLibPath') ?? false;
        const provider = virtualOnly ? target?.interactiveProvider : undefined;
        const policy = provider
            ? provider === 'webr'
                ? 'webR'
                : 'native'
            : resourceConfig.get<string>('lsp.runtime', 'auto');
        const sessionPath = provider && policy === 'native' ? target?.rPath : undefined;
        const resolution =
            policy === 'webR' || sessionPath
                ? undefined
                : await withRpcCancellation(
                      () =>
                          resolveRPath(
                              resource,
                              policy === 'native' &&
                                  !provider &&
                                  workspace.textDocuments.some(isOrdinaryRDocument),
                          ),
                      signal,
                  );
        if (this.disposed) {
            throw new Error('The R language service is shutting down.');
        }
        const rPath = (sessionPath ? resolveExecutable(sessionPath, cwd) : resolution?.path) ?? '';
        if (!rPath && policy === 'auto' && resolution?.setting) {
            const message = `Cannot find the R executable configured by r.${resolution.setting}. Fix or clear this setting, or set r.lsp.runtime to "webR", then reload the window.`;
            this.outputChannel.appendLine(`Skipping the R language server in ${cwd}. ${message}`);
            // Several notebook cells can request the same missing executable.
            const setting = resolution.setting;
            if (!this.pathWarnings.has(setting)) {
                this.pathWarnings.add(setting);
                const clear = () => this.pathWarnings.delete(setting);
                void window.showErrorMessage(message).then(clear, clear);
            }
            return undefined;
        }
        if (!rPath && policy === 'native') {
            if (provider) {
                throw new Error(
                    `Cannot start the R language server for the ${provider} Interactive session: native R executable ${target?.rPath ?? 'not found'}.`,
                );
            }
            this.outputChannel.appendLine(
                `Skipping the R language server in ${cwd} because no R executable was found.`,
            );
            return undefined;
        }
        if (debug) {
            console.log(`R path: ${rPath}`);
        }
        const use_stdio = this.config.get<boolean>('lsp.use_stdio');
        const env = Object.create(process.env) as NodeJS.ProcessEnv;
        env.VSCR_LSP_DEBUG = debug ? 'TRUE' : 'FALSE';
        env.VSCR_LSP_VIRTUAL_DOCUMENTS = virtualOnly ? 'TRUE' : 'FALSE';
        env.VSCR_LSP_SYNTHETIC_WORKSPACE = syntheticWorkspace ? 'TRUE' : 'FALSE';
        env.VSCR_LIB_PATHS = target?.libraryPaths ? '' : getRLibPaths();
        env.VSCR_LSP_SESSION_LIB_PATHS = target?.libraryPaths?.join('\n') ?? '';
        env.VSCR_USE_RENV_LIB_PATH = useRenvLibPath ? 'TRUE' : 'FALSE';

        const lang = this.config.get<string>('lsp.lang');
        if (lang !== '') {
            env.LANG = lang;
        } else if (env.LANG === undefined) {
            env.LANG = 'en_US.UTF-8';
        }

        if (debug) {
            console.log(`LANG: ${env.LANG}`);
        }

        const rScriptPath = extensionContext.asAbsolutePath('R/languageServer.R');
        const options = { cwd: cwd, env: env };
        const args = (
            resourceConfig
                .get<string[]>('lsp.args')
                ?.map((value) => substituteVariables(value, resource)) ?? []
        ).concat(
            '--silent',
            '--no-echo',
            '--no-save',
            '--no-restore',
            '-e',
            'base::source(base::commandArgs(TRUE))',
            '--args',
            rScriptPath,
        );

        const tcpServerOptions = async (): Promise<StreamInfo> => {
            const transport = await connectTcpLanguageServer((port) => {
                env.VSCR_LSP_PORT = String(port);
                return client.ownProcess(this.spawnServer(client, rPath, args, options));
            }, client.startupSignal);
            client.ownSocket(transport.reader);
            return transport;
        };

        const fileWatcher = rPath ? workspace.createFileSystemWatcher('**/*.{R,r}') : undefined;

        // Options to control the language client
        const clientOptions: LanguageClientOptions = {
            // Register the server for selected R documents
            documentSelector: selector,
            uriConverters: !rPath
                ? undefined
                : {
                      // VS Code by default %-encodes even the colon after the drive letter
                      // NodeJS handles it much better
                      // languageserver interprets vscode-notebook-cell paths as real files.
                      // Unsaved Interactive notebooks have no such file; namespace linters
                      // call normalizePath even with lint_cache disabled. Use an opaque
                      // scheme so the server lints the text like an unsaved input document.
                      // Preserve the full path/fragment and translate every result back.
                      code2Protocol: (uri) =>
                          new URL(
                              (uri.scheme === 'vscode-notebook-cell' && pathlessNotebook
                                  ? uri.with({ scheme: 'vscode-r-cell' })
                                  : uri
                              ).toString(true),
                          ).toString(),
                      protocol2Code: (str) => {
                          const uri = Uri.parse(str);
                          return uri.scheme === 'vscode-r-cell'
                              ? uri.with({ scheme: 'vscode-notebook-cell' })
                              : uri;
                      },
                  },
            workspaceFolder: workspaceFolder,
            outputChannel: this.outputChannel,
            synchronize: {
                // Synchronize the setting section 'r' to the server
                configurationSection: 'r.lsp',
                fileEvents: fileWatcher,
            },
            middleware: {
                ...completionMiddleware,
                provideSignatureHelp: async (document, position, context, token, next) => {
                    const result = await next(document, position, context, token);
                    // An empty LSP result still suppresses other VS Code providers.
                    // Preserve source/package signatures, then consult this session.
                    return result?.signatures.length
                        ? result
                        : this.sessionSignatures.provideSignatureHelp(document, position, token);
                },
                didChange: (event, next) => {
                    if (
                        event.document.uri.scheme === 'vscode-interactive-input' &&
                        !event.document.getText().trim()
                    ) {
                        client.diagnostics?.delete(event.document.uri);
                    }
                    return next(event);
                },
                handleDiagnostics: (uri, diagnostics, next) => {
                    const supportedSchemes = [
                        WEBR_FILE_SCHEME,
                        WEBR_PROJECT_SCHEME,
                        'file',
                        'untitled',
                        'vscode-notebook-cell',
                        'vscode-interactive-input',
                    ];

                    // Drop diagnostics for unsupported schemes (like git://)
                    if (!supportedSchemes.includes(uri.scheme)) {
                        return next(uri, []);
                    }

                    // Drop diagnostics for files that no longer exist on disk
                    if (uri.scheme === 'file' && !fs.existsSync(uri.fsPath)) {
                        return next(uri, []);
                    }
                    // An empty prompt is ready for the next command, not an R source file
                    // needing whitespace repairs. Also reject late replies after it clears.
                    if (
                        uri.scheme === 'vscode-interactive-input' &&
                        !workspace.textDocuments
                            .find((document) => document.uri.toString() === uri.toString())
                            ?.getText()
                            .trim()
                    ) {
                        return next(uri, []);
                    }

                    return next(uri, diagnostics);
                },
            },
            revealOutputChannelOn: RevealOutputChannelOn.Never,
            errorHandler: {
                error: () => {
                    return {
                        action: ErrorAction.Continue,
                    };
                },
                closed: () => {
                    if (!rPath && !this.disposed && client.isRunning()) {
                        // The language client unregisters disconnected providers after
                        // this callback. Offer recovery once that cleanup has finished.
                        setTimeout(
                            () => this.offerWebRRetry(client, 'Worker connection closed.'),
                            0,
                        );
                        return { action: CloseAction.DoNotRestart, handled: true };
                    }
                    return { action: CloseAction.DoNotRestart };
                },
            },
        };

        // Create the language client and start the client.
        if (!rPath) {
            client = new CancellableLanguageClient(
                'r',
                'R Language Server (webR)',
                async () => {
                    await this.waitForRDocument(client.startupSignal, virtualOnly);
                    const baseUrl = await withRpcCancellation(
                        () => prepareNodeWebR(extensionContext.globalStorageUri.fsPath),
                        client.startupSignal,
                    );
                    this.outputChannel.appendLine(
                        'Starting the webR language server for open documents.',
                    );
                    const session = await createWebRLanguageSession({
                        baseUrl,
                        signal: client.startupSignal,
                        loadAsset: cachedWebRAssets(extensionContext),
                        packageSource:
                            provider === 'webr'
                                ? target?.webRPackageSource?.forWorker()
                                : undefined,
                    });
                    client.ownResource(() => session.close());
                    if (
                        target &&
                        selector.some(
                            (filter) =>
                                'scheme' in filter &&
                                (filter.scheme === WEBR_FILE_SCHEME ||
                                    filter.scheme === WEBR_PROJECT_SCHEME),
                        )
                    ) {
                        // The VS Code selector matches a path. URI authority still distinguishes
                        // separate host sessions that happen to use the same generation string.
                        const worker = {
                            ...session,
                            dispatch(message: Message) {
                                if (Message.isRequest(message) || Message.isNotification(message)) {
                                    const uri = (
                                        message.params as
                                            | { textDocument?: { uri?: unknown } }
                                            | undefined
                                    )?.textDocument?.uri;
                                    if (typeof uri === 'string') {
                                        const documentUri = Uri.parse(uri);
                                        const owner = sessionFileOwner(documentUri);
                                        const matches =
                                            documentUri.scheme === WEBR_PROJECT_SCHEME
                                                ? webRProjectKey(documentUri) ===
                                                  workspaceFolder?.uri.toString()
                                                : owner &&
                                                  `${owner.id}:${owner.generation}` ===
                                                      target.sessionId;
                                        if (!matches) {
                                            return Promise.resolve(
                                                Message.isRequest(message)
                                                    ? [
                                                          {
                                                              jsonrpc: '2.0',
                                                              id: message.id,
                                                              result: null,
                                                          },
                                                      ]
                                                    : [],
                                            );
                                        }
                                    }
                                }
                                return session.dispatch(message);
                            },
                        };
                        return createWebRMessageTransports(worker);
                    }
                    return createWebRMessageTransports(session);
                },
                clientOptions,
                signal,
            );
        } else if (use_stdio && process.platform !== 'win32') {
            client = new CancellableLanguageClient(
                'r',
                'R Language Server',
                { command: rPath, args: args, options: options },
                clientOptions,
                signal,
            );
        } else {
            client = new CancellableLanguageClient(
                'r',
                'R Language Server',
                tcpServerOptions,
                clientOptions,
                signal,
            );
        }

        this.startingClients.add(client);
        try {
            await client.start();
            signal.throwIfAborted();
            extensionContext.subscriptions.push(client);
            if (fileWatcher) {
                extensionContext.subscriptions.push(fileWatcher);
            }
            return client;
        } catch (error) {
            fileWatcher?.dispose();
            await client.dispose();
            throw error;
        } finally {
            this.startingClients.delete(client);
        }
    }

    private async waitForRDocument(signal: AbortSignal, virtualOnly: boolean): Promise<void> {
        // A native Interactive notebook must not wake a separate desktop webR
        // worker merely because webR was selected for ordinary source files.
        const isR = virtualOnly
            ? (doc: TextDocument) =>
                  (doc.uri.scheme === 'vscode-interactive-input' ||
                      doc.uri.scheme === 'vscode-notebook-cell' ||
                      doc.uri.scheme === WEBR_FILE_SCHEME ||
                      doc.uri.scheme === WEBR_PROJECT_SCHEME) &&
                  (doc.languageId === 'r' || doc.languageId === 'rmd')
            : isOrdinaryRDocument;
        if (workspace.textDocuments.some(isR)) {
            return;
        }
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
            const listener = workspace.onDidOpenTextDocument((doc) => {
                if (isR(doc)) {
                    cleanup();
                    resolve();
                }
            });
            const cancel = () => {
                cleanup();
                reject(signal.reason);
            };
            const cleanup = () => {
                listener.dispose();
                signal.removeEventListener('abort', cancel);
            };
            signal.addEventListener('abort', cancel, { once: true });
        });
    }

    private checkClient(name: string): boolean {
        if (this.initSet.has(name)) {
            return true;
        }
        const client = this.clients.get(name);
        if (client && client.needsStop()) {
            return true;
        }
        this.initSet.add(name);
        return false;
    }

    private async startDocumentClient(
        key: string,
        selector: DocumentFilter[],
        cwd: string,
        folder: WorkspaceFolder | undefined,
        resource?: Uri,
        owner?: ClientOwner,
    ): Promise<void> {
        const controller = new AbortController();
        const superseded = new Promise<void>((resolve) => {
            this.documentStarts.set(key, {
                owner,
                supersede: () => {
                    resolve();
                    controller.abort();
                },
            });
        });
        try {
            const startup = this.createClient(
                selector,
                cwd,
                folder,
                resource,
                owner?.session,
                AbortSignal.any([this.startupCancellation.signal, controller.signal]),
            );
            const client = await Promise.race([startup, superseded]);
            if (controller.signal.aborted) {
                // Release the queue even if startup cannot be interrupted. A late
                // client belongs to this attempt alone and must never be published.
                void this.trackStop(
                    startup.then(
                        (late) => late?.stop(),
                        () => undefined,
                    ),
                );
            } else if (client) {
                this.clients.set(key, client);
            } else {
                this.clients.delete(key);
            }
        } finally {
            this.documentStarts.delete(key);
            // A file can start a shared folder client. Release the key we acquired.
            this.initSet.delete(key);
        }
    }

    private getKey(uri: Uri): string {
        switch (uri.scheme) {
            case 'untitled':
                return uri.scheme;
            case WEBR_PROJECT_SCHEME:
                return webRProjectKey(uri) || uri.toString();
            case WEBR_FILE_SCHEME: {
                const owner = sessionFileOwner(uri);
                return owner
                    ? `${WEBR_FILE_SCHEME}://${owner.id}/${owner.generation}`
                    : uri.toString();
            }
            case 'vscode-notebook-cell':
                return `vscode-notebook:${uri.fsPath}`;
            default:
                return uri.toString(true);
        }
    }

    private startMultiLanguageService(virtualOnly = false): void {
        if (this.documentListenersStarted) {
            return;
        }
        this.documentListenersStarted = true;
        // Record the owner used to start each virtual client. A queued ordinary
        // open may reuse that client after the document has acquired a new owner.
        const clientTargets = new Map<string, ClientOwner>();
        const didOpenTextDocument = async (document: TextDocument) => {
            if (
                virtualOnly &&
                ![
                    'vscode-notebook-cell',
                    'vscode-interactive-input',
                    WEBR_FILE_SCHEME,
                    WEBR_PROJECT_SCHEME,
                ].includes(document.uri.scheme)
            ) {
                return;
            }
            if (
                ![
                    'file',
                    'untitled',
                    'vscode-notebook-cell',
                    'vscode-interactive-input',
                    WEBR_FILE_SCHEME,
                    WEBR_PROJECT_SCHEME,
                ].includes(document.uri.scheme)
            ) {
                return;
            }

            if (document.languageId !== 'r' && document.languageId !== 'rmd') {
                return;
            }

            const target =
                document.uri.scheme === 'vscode-interactive-input' ||
                document.uri.scheme === 'vscode-notebook-cell' ||
                document.uri.scheme === WEBR_FILE_SCHEME ||
                document.uri.scheme === WEBR_PROJECT_SCHEME
                    ? boundSessionForDocument(document.uri)
                    : undefined;
            const owner = target && {
                session: target,
                revision: target.languageEnvironmentRevision,
            };
            const projectFile = document.uri.scheme === WEBR_PROJECT_SCHEME;
            const folder = workspace.getWorkspaceFolder(
                target && !projectFile ? Uri.file(target.workingDir) : document.uri,
            );

            const sessionFile = document.uri.scheme === WEBR_FILE_SCHEME;
            if (document.uri.scheme === 'vscode-interactive-input' || sessionFile || projectFile) {
                if (
                    projectFile &&
                    (!folder || target?.interactiveProvider !== 'webr' || target.processExited)
                ) {
                    return;
                }
                const file = sessionFileOwner(document.uri);
                if (
                    sessionFile &&
                    (!file ||
                        target?.interactiveProvider !== 'webr' ||
                        target.sessionId !== `${file.id}:${file.generation}`)
                ) {
                    return;
                }
                // The same key as the queue and close use, which skip encoding.
                const key = this.getKey(document.uri);
                if (!this.checkClient(key)) {
                    const selector: DocumentFilter[] =
                        projectFile && folder
                            ? ['r', 'rmd'].map((language) => ({
                                  scheme: WEBR_PROJECT_SCHEME,
                                  language,
                                  pattern: { baseUri: folder.uri.toString(), pattern: '**/*' },
                              }))
                            : file
                              ? ['r', 'rmd'].map((language) => ({
                                    scheme: WEBR_FILE_SCHEME,
                                    language,
                                    pattern: `/${file.generation}/**`,
                                }))
                              : [
                                    {
                                        scheme: 'vscode-interactive-input',
                                        language: 'r',
                                        pattern: document.uri.fsPath,
                                    },
                                ];
                    await this.startDocumentClient(
                        key,
                        selector,
                        target?.workingDir ?? folder?.uri.fsPath ?? os.homedir(),
                        folder,
                        folder?.uri ?? document.uri,
                        owner,
                    );
                    if (owner && this.clients.has(key)) {
                        clientTargets.set(key, owner);
                    }
                }
                return;
            }

            // Each notebook uses a server started from parent folder
            if (document.uri.scheme === 'vscode-notebook-cell') {
                const key = this.getKey(document.uri);
                if (!this.checkClient(key)) {
                    console.log(`Start language server for ${document.uri.toString(true)}`);
                    const documentSelector: DocumentFilter[] = [
                        {
                            scheme: 'vscode-notebook-cell',
                            language: 'r',
                            pattern: `${document.uri.fsPath}`,
                        },
                    ];
                    await this.startDocumentClient(
                        key,
                        documentSelector,
                        target?.workingDir ?? folder?.uri.fsPath ?? dirname(document.uri.fsPath),
                        folder,
                        folder?.uri ?? document.uri,
                        owner,
                    );
                    if (owner && this.clients.has(key)) {
                        clientTargets.set(key, owner);
                    }
                }
                return;
            }

            if (folder) {
                // Each workspace uses a server started from the workspace folder
                const key = this.getKey(folder.uri);
                if (!this.checkClient(key)) {
                    console.log(`Start language server for ${document.uri.toString(true)}`);
                    const pattern = `${folder.uri.fsPath}/**/*`;
                    const documentSelector: DocumentFilter[] = [
                        { scheme: 'file', language: 'r', pattern: pattern },
                        { scheme: 'file', language: 'rmd', pattern: pattern },
                    ];
                    await this.startDocumentClient(
                        key,
                        documentSelector,
                        folder.uri.fsPath,
                        folder,
                        folder.uri,
                    );
                }
            } else {
                // All untitled documents share a server started from home folder
                if (document.uri.scheme === 'untitled') {
                    const key = this.getKey(document.uri);
                    if (!this.checkClient(key)) {
                        console.log(`Start language server for ${document.uri.toString(true)}`);
                        const documentSelector: DocumentFilter[] = [
                            { scheme: 'untitled', language: 'r' },
                            { scheme: 'untitled', language: 'rmd' },
                        ];
                        await this.startDocumentClient(
                            key,
                            documentSelector,
                            os.homedir(),
                            undefined,
                            document.uri,
                        );
                    }
                    return;
                }

                // Each file outside workspace uses a server started from parent folder
                if (document.uri.scheme === 'file') {
                    const key = this.getKey(document.uri);
                    if (!this.checkClient(key)) {
                        console.log(`Start language server for ${document.uri.toString(true)}`);
                        const documentSelector: DocumentFilter[] = [
                            { scheme: 'file', pattern: document.uri.fsPath },
                        ];
                        await this.startDocumentClient(
                            key,
                            documentSelector,
                            dirname(document.uri.fsPath),
                            undefined,
                            document.uri,
                        );
                    }
                    return;
                }
            }
        };

        // Starting, restarting, and stopping a key's server run in order, so a
        // document closed while its server starts stops that server once it is
        // registered.
        const enqueue = (key: string, task: () => void | Promise<void>): void => {
            const update = (this.clientUpdates.get(key) ?? Promise.resolve())
                .then(task)
                // A failed task must not stop the tasks queued after it.
                .catch((error: unknown) => {
                    this.outputChannel.appendLine(
                        `Failed to update language server: ${String(error)}`,
                    );
                });
            this.clientUpdates.set(key, update);
            void update.then(() => {
                if (this.clientUpdates.get(key) === update) {
                    this.clientUpdates.delete(key);
                }
            });
        };

        const didCloseTextDocument = (document: TextDocument): void => {
            const key = this.getKey(document.uri);
            enqueue(key, () => {
                const client = this.clients.get(key);
                if (!client) {
                    // Most closes, such as of a file in a workspace folder,
                    // have no server of their own.
                    clientTargets.delete(key);
                    return;
                }
                // Keep the server while another document uses it: a cell of the
                // same notebook, another untitled document, or the same input
                // or file opened again since it was closed, unless it reopened
                // in a language without a server, such as after a change of
                // language mode.
                const inUse = workspace.textDocuments.some(
                    (doc) =>
                        this.getKey(doc.uri) === key &&
                        (doc.uri.scheme === 'vscode-notebook-cell' ||
                            doc.uri.scheme === 'untitled' ||
                            doc.languageId === 'r' ||
                            doc.languageId === 'rmd'),
                );
                if (inUse) {
                    return;
                }
                // Otherwise stop it: the last cell of a notebook, the last
                // untitled document, an input, or a file outside the workspace
                // was closed. A workspace folder's server has another key.
                clientTargets.delete(key);
                this.clients.delete(key);
                this.initSet.delete(key);
                void this.stopClient(client);
            });
        };

        const updateDocument = (document: TextDocument, restart = false): void => {
            const key = this.getKey(document.uri);
            // A binding can arrive while the workspace runtime is still loading.
            // Supersede that attempt now; keep registered client stops in the queue.
            const pending = this.documentStarts.get(key);
            if (
                restart &&
                pending &&
                ownerChanged(pending.owner, boundSessionForDocument(document.uri))
            ) {
                pending.supersede();
            }
            enqueue(key, async () => {
                try {
                    if (this.disposed || document.isClosed) {
                        return;
                    }
                    const target = boundSessionForDocument(document.uri);
                    // Rebinding retained cells can report the same notebook owner
                    // repeatedly. Restart its shared server only once per owner.
                    const owner = clientTargets.get(key);
                    if (restart && ownerChanged(owner, target)) {
                        const client = this.clients.get(key);
                        this.clients.delete(key);
                        clientTargets.delete(key);
                        this.initSet.delete(key);
                        if (client) {
                            await this.stopClient(client);
                        }
                    }
                    await didOpenTextDocument(document);
                } catch (error) {
                    this.outputChannel.appendLine(
                        `Failed to start language server: ${String(error)}`,
                    );
                }
            });
        };
        this.listeners.push(
            onDidBindSessionDocument((uri) => {
                if (
                    ![
                        'vscode-notebook-cell',
                        'vscode-interactive-input',
                        WEBR_FILE_SCHEME,
                        WEBR_PROJECT_SCHEME,
                    ].includes(uri.scheme)
                ) {
                    return;
                }
                const document = workspace.textDocuments.find(
                    (doc) =>
                        !doc.isClosed &&
                        (doc.languageId === 'r' || doc.languageId === 'rmd') &&
                        this.getKey(doc.uri) === this.getKey(uri),
                );
                if (document) {
                    updateDocument(document, true);
                }
            }),
        );
        this.listeners.push(
            workspace.onDidOpenTextDocument((document) => updateDocument(document)),
        );
        this.listeners.push(workspace.onDidCloseTextDocument(didCloseTextDocument));
        workspace.textDocuments.forEach((document) => updateDocument(document));
        this.listeners.push(
            workspace.onDidChangeWorkspaceFolders((event) => {
                for (const folder of event.removed) {
                    const key = this.getKey(folder.uri);
                    const client = this.clients.get(key);
                    if (client) {
                        this.clients.delete(key);
                        this.initSet.delete(key);
                        void this.stopClient(client);
                    }
                }
            }),
        );
    }

    private async startLanguageService(): Promise<void> {
        let useMultiServer = false;
        const multiServerConfig = this.config.get<boolean>('lsp.multiServer');

        if (multiServerConfig === true) {
            useMultiServer = true;
        }

        if (useMultiServer) {
            this.startMultiLanguageService();
        } else {
            // A workspace runtime can be unavailable or take time to download.
            // Bound Interactive clients already know which runtime they need.
            this.startMultiLanguageService(true);
            const documentSelector: DocumentFilter[] = [
                { scheme: 'file', language: 'r' },
                { scheme: 'file', language: 'rmd' },
                { scheme: 'untitled', language: 'r' },
                { scheme: 'untitled', language: 'rmd' },
            ];

            const roots = workspace.workspaceFolders;
            if (roots?.[0]?.uri.scheme === WEBR_PROJECT_SCHEME) {
                // A project can open only webR documents. Wait for an ordinary
                // source editor before resolving or launching a native workspace server.
                await this.waitForRDocument(this.startupCancellation.signal, false);
            }
            const workspaceFolder = roots?.find(
                (folder) => folder.uri.scheme !== WEBR_PROJECT_SCHEME,
            );
            const cwd = workspaceFolder?.uri.fsPath ?? os.homedir();
            const client = await this.createClient(
                documentSelector,
                cwd,
                undefined,
                workspaceFolder?.uri,
            );
            if (this.disposed) {
                await client?.stop();
                return;
            }
            if (client) {
                this.clients.set('global', client);
            }
        }
    }

    private async stopLanguageService(): Promise<void> {
        this.disposed = true;
        this.startupCancellation.abort();
        this.startingClients.forEach((client) => client.cancelStartup());
        for (const listener of this.listeners) {
            listener.dispose();
        }
        this.stopRegisteredClients();
        await this.startup;
        await Promise.all(this.clientUpdates.values());
        // An in-flight document update may have just registered its client.
        this.stopRegisteredClients();
        await Promise.all(this.stoppingClients);
    }
}
