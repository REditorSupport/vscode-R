import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { atomicJson } from '../journal';
import { AgentSettings, ArfRegistryEnvironment, object, Submission } from '../protocol';
import {
    BackendCapabilities,
    BackendEvent,
    ClientReply,
    type DispatchOptions,
    DispatchNotSentError,
    InputReply,
    InspectionRequest,
    ResizePlotRequest,
    SessionBackend,
    socketInspectionMethod,
    VIEWER_OPENING_METHODS,
} from '../backend';
import { SessBridge, SessRequestTimeoutError } from './sessBridge';
import { WORKSPACE_VIEW_LATE_MESSAGE } from '../../sessProtocol';
import { SessGraphics } from './sessGraphics';
import { Arf } from './arf';
import { rString } from './rCode';
import { exposeInspectionExpression, InspectionError } from './arfInspection';

export interface SessOptions {
    frontend: 'r' | 'arf';
    ownership: 'managed' | 'adopted';
    rPath: string;
    library: string;
    resources: string;
    arfPath?: string;
    arfEndpoint?: string;
    arfSessionId?: string;
    arfPid?: number;
    arfDiscoveryDirectory?: string;
    arfRegistryEnvironment?: ArfRegistryEnvironment;
    plotBackend: 'auto' | 'jgd' | 'standard';
}

export class SessBackend implements SessionBackend {
    readonly ownership: 'managed' | 'adopted';
    readonly capabilities: BackendCapabilities;
    private listeners = new Set<(event: BackendEvent) => void>();
    private bridge: SessBridge;
    private graphics: SessGraphics;
    private frontend: Arf;
    private completion?: Record<string, unknown>;
    private outputDrained = false;
    private stderrFlushed = false;
    private orderedEvents = new Map<number, { event: Record<string, unknown>; bytes: number }>();
    private orderedOutput: ({ eventId: number } | { text: string })[] = [];
    private bufferedBytes = 0;
    private bufferedEventBytes = 0;
    private outputFailed = false;
    private runtime: string;
    private token = randomBytes(32).toString('hex');
    private current?: string;
    private closed = false;
    private disposing?: Promise<void>;
    private startup?: Promise<void>;
    constructor(
        private settings: AgentSettings,
        private options: SessOptions,
    ) {
        if (options.frontend !== 'arf') {
            throw new Error(
                'R Interactive now requires arf. Start an arf session or use an ordinary R terminal.',
            );
        }
        this.ownership = options.ownership;
        this.capabilities = {
            streaming: options.ownership === 'managed',
            stdin: false,
            debugger: false,
            tables: true,
            html: true,
            inspection: true,
            // Whether a slow inspection is stopped at its deadline, which needs
            // arf handler calls. An adopted session is known only after attaching.
            inspectionDeadline: options.ownership === 'managed',
            interrupt: true,
            jgd: false,
            // Settled when R is ready. Always reported, so that clients can
            // tell an agent from an earlier release, which omits it.
            jdv: false,
            plotResize: false,
            restart: options.ownership === 'managed',
        };
        this.runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'r-b-'));
        fs.chmodSync(this.runtime, 0o700);
        this.bridge = new SessBridge(
            this.runtime,
            this.token,
            (event) => this.emit(event),
            (message) => this.receive(message),
            (method, params) => this.notification(method, params, this.current),
        );
        this.graphics = new SessGraphics(
            { ...options, historyLimit: settings.historyLimit },
            (event) => this.emit(event),
        );
        const output = (event: BackendEvent): void => {
            if (this.closed || (this.outputFailed && event.type === 'stream')) {
                return;
            }
            if (
                event.type === 'stream' &&
                event.channel === 'stdout' &&
                this.ownership === 'managed'
            ) {
                this.orderedOutput.push({ text: event.text });
                this.bufferedBytes += Buffer.byteLength(event.text);
                this.drainEvents();
            } else {
                this.emit(
                    event.type === 'stream' ? { ...event, executionId: this.current } : event,
                );
            }
        };
        this.frontend = new Arf(
            options.arfPath ?? 'arf',
            settings.directory,
            options.arfEndpoint,
            this.ownership === 'adopted',
            output,
            this.token,
            (message, channel) => this.runtimeEvent(message, channel),
            { sessionId: options.arfSessionId, pid: options.arfPid },
            options.arfDiscoveryDirectory,
            options.arfRegistryEnvironment,
        );
    }
    onEvent(listener: (event: BackendEvent) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    private emit(event: BackendEvent): void {
        if (this.closed) {
            return;
        }
        if ((event.type === 'metadata' || event.type === 'ready') && event.metadata.rPid) {
            this.frontend.process.setPid(event.metadata.rPid);
        }
        if (event.type === 'clientRequest' && !event.executionId) {
            event = { ...event, executionId: this.current };
        }
        if (event.type === 'exit') {
            this.startupJdv.abort();
            this.graphics.flush();
            this.graphics.dispose();
        }
        for (const listener of this.listeners) {
            listener(event);
        }
    }
    start(): Promise<void> {
        return (this.startup ??= this.startRuntime());
    }
    private readonly startupJdv = new AbortController();

    private async prepareJdv(): Promise<string> {
        const setup = this.settings.jdvStartup;
        if (!setup) {
            return '';
        }
        const loadEnvironment = `base::local({tools <- base::new.env(); base::sys.source(${rString(setup.libraryHelper)}, envir=tools);`;
        const toolArgs = `"jdv",${rString(setup.minimumVersion)},${rString(setup.toolRoot)}`;
        if (setup.offer) {
            await this.offerJdv(setup.offer, loadEnvironment, toolArgs);
        }
        return `${loadEnvironment}
            tools$tool_library_load(${toolArgs})});
        `;
    }

    /** Ask the extension host to offer jdv if R reports that it needs one. */
    private async offerJdv(
        offer: NonNullable<NonNullable<AgentSettings['jdvStartup']>['offer']>,
        loadEnvironment: string,
        toolArgs: string,
    ): Promise<void> {
        try {
            const { install, detached } = await this.frontend.startupCheck(
                `${loadEnvironment}
                selected <- tools$tool_library_check(${toolArgs});
                install <- base::isTRUE(selected$install_required);
                if (install) {
                    encode <- function(value) base::vapply(base::enc2utf8(base::as.character(value)), utils::URLencode, "", reserved=TRUE, repeated=TRUE, USE.NAMES=FALSE);
                    line <- function(key, value) if (base::length(value)) base::paste0(key, "=", encode(value)) else base::character();
                    base::writeLines(base::c(
                        line("pid", base::Sys.getpid()), line("rHome", base::R.home()),
                        line("libraries", base::.libPaths()), line("repos", base::Filter(base::Negate(base::is.na), base::unname(base::getOption("repos")))),
                        line("packageType", base::getOption("pkgType")), line("userAgent", base::getOption("HTTPUserAgent")),
                        line("userAgentNull", if (base::is.null(base::getOption("HTTPUserAgent"))) TRUE),
                        line("runtime", base::paste0(base::R.version$platform, "|", base::R.version$major, ".", base::strsplit(base::R.version$minor, ".", fixed=TRUE)[[1L]][1L]))
                    ), ${rString(offer.environmentFile)}, useBytes=TRUE)
                };
                base::cat(base::ifelse(install, "TRUE", "FALSE"))})`,
            );
            const signal = AbortSignal.any([this.startupJdv.signal, detached]);
            if (install && !signal.aborted) {
                const body = '{}';
                await new Promise<void>((resolve, reject) => {
                    const request = http.request(
                        {
                            socketPath: offer.endpoint,
                            method: 'POST',
                            path: '/',
                            headers: {
                                authorization: offer.token,
                                'content-length': Buffer.byteLength(body),
                            },
                            // Aborting ends the offer in the extension host, which then
                            // neither installs nor saves a dismissal.
                            signal,
                        },
                        (response) => {
                            response.resume();
                            response.once('end', resolve);
                            response.once('error', reject);
                        },
                    );
                    request.once('error', reject);
                    request.setTimeout(540_000, () => {
                        request.destroy(new Error('jdv startup preparation timed out'));
                    });
                    request.end(body);
                });
            }
        } catch (error) {
            this.emit({
                type: 'warning',
                message: `Optional jdv preparation was skipped: ${String(error)}`,
            });
        }
    }

    private async startRuntime(): Promise<void> {
        await this.bridge.start();
        if (this.closed) {
            throw new Error('Backend disposed during startup');
        }
        // arf runs the project's startup files once. The separate graphics processes
        // can then use its library order without sourcing those files themselves.
        await this.frontend.start(
            { ...process.env, SESS_ENDPOINT: this.bridge.endpoint, JGD_SOCKET: '' },
            exposeInspectionExpression(this.options.library),
        );
        const loadJdv = await this.prepareJdv();
        const hostLibraries = await this.graphics.start(async () => {
            const { libraryPaths, rHome } = await this.frontend.rEnvironment();
            return {
                rPath:
                    rHome && path.isAbsolute(rHome)
                        ? path.join(rHome, 'bin', process.platform === 'win32' ? 'R.exe' : 'R')
                        : this.options.rPath,
                libraryPaths: [...libraryPaths, this.options.library],
            };
        });
        if (this.closed) {
            this.graphics.dispose();
            throw new Error('Backend disposed during startup');
        }
        this.capabilities.jgd = this.graphics.enabled;
        this.capabilities.plotResize = this.graphics.enabled;
        const bootstrap = path.join(this.runtime, 'bootstrap.json');
        atomicJson(bootstrap, {
            sess: this.bridge.endpoint,
            jgd: this.graphics.endpoint,
            token: this.token,
            useJgd: this.graphics.enabled,
        });
        // renv can overwrite these variables in arf. Its host-only support packages
        // remain reachable with the library environment inherited by the agent.
        const libraryEnv = ['R_LIBS', 'R_LIBS_USER', 'R_LIBS_SITE'].map((name) => {
            const value = process.env[name];
            return `${name}=${value === undefined ? 'NA_character_' : rString(value)}`;
        });
        const support = hostLibraries
            ? `support_libraries=c(${hostLibraries.map(rString).join(',')})`
            : `host_library_env=c(${libraryEnv.join(',')})`;
        // TODO: Loading jdv shares bootstrap's 30-second deadline, so a jdv whose
        // .onLoad stalls fails Interactive startup. Bound the optional load on
        // its own so that mandatory initialisation can still start and finish.
        // A separate request alone is not enough while R is still in .onLoad.
        const code =
            `base::tryCatch({${loadJdv}}, error=function(e) base::message("Could not load optional jdv: ", base::conditionMessage(e))); ` +
            `base::source(${rString(path.join(this.options.resources, 'interactive-worker.R'))}, local=base::new.env(parent=base::baseenv()))$value(` +
            `${rString(this.options.library)}, ${rString(bootstrap)}, ${support}, managed=${this.ownership === 'managed' ? 'TRUE' : 'FALSE'})`;
        await this.frontend.bootstrap(code);
    }
    setJdvRoute(revision: number, address?: string, viewKinds?: readonly string[]): void {
        this.bridge.setJdvRoute(revision, address, viewKinds);
    }
    async dispatch(submission: Submission, options?: DispatchOptions): Promise<void> {
        await this.startup;
        if (this.closed) {
            throw new Error('Backend is disposed');
        }
        this.current = submission.id;
        this.completion = undefined;
        this.stderrFlushed = false;
        this.outputDrained = false;
        try {
            // A route that R failed to apply earlier is tried once more per dispatch.
            // If sess stops answering while arf still runs cells, every cell then
            // waits for the route request to time out (10 seconds) before it runs.
            // A retry interval per failed revision would avoid repeating that wait.
            let retry = true;
            await this.frontend.dispatch(submission, options?.signal, {
                pending: (signal) => {
                    const pending = this.bridge.pendingJdvRoute(signal, retry);
                    retry = false;
                    return pending;
                },
                revision: () => this.bridge.jdvRouteRevision(),
            });
        } catch (error) {
            if (error instanceof DispatchNotSentError) {
                this.current = undefined;
            }
            throw error;
        }
        this.outputDrained = true;
        if (this.ownership === 'adopted' && this.completion) {
            this.finish(this.completion);
        }
    }
    async inspect(request: InspectionRequest): Promise<unknown> {
        if (VIEWER_OPENING_METHODS.has(request.method)) {
            // These open a viewer at the route R has applied, so they first
            // wait for R to apply the latest one. Over arf they run
            // independently of the sess socket, and over the socket a route
            // that R rejected would still leave the previous one in place.
            // The wait counts towards the time the request has to start.
            const startBy = request.startBy ?? Date.now() + (request.timeout ?? 5000);
            request = { ...request, startBy };
            await this.untilJdvRouteApplied(startBy);
            if (Date.now() >= startBy) {
                throw new InspectionError(
                    'queue_timeout',
                    `R inspection '${request.method}' waited for the jdv viewer route past its start deadline`,
                );
            }
            // TODO: This is the last check before the request leaves the agent.
            // A viewer open that then waits in R's queue still runs after another
            // window takes control and R applies the new route, so it opens in
            // that window. Carry the lease revision the request was accepted under
            // to R, and have R open the viewer only while its route still matches.
            if (request.current && !request.current()) {
                throw new Error('Control of the session changed before the viewer could open');
            }
            if (!this.bridge.jdvRouteApplied()) {
                // R may still hold the route of a window that lost control.
                throw new Error('R has not applied the current jdv viewer route; try again');
            }
        }
        if (request.method === 'workspace_view') {
            const route = this.bridge.workspaceJdvRoute();
            if (route) {
                request = {
                    ...request,
                    params: {
                        ...request.params,
                        jdv_revision: route.revision,
                        jdv_address: route.address,
                    },
                };
            }
        }
        // An adopted session that does not publish the handlers keeps the socket,
        // as do the methods that are never published.
        if (this.frontend.callsInspection() && !socketInspectionMethod(request.method)) {
            return this.frontend.inspect(request);
        }
        const method = request.method;
        return this.bridge
            .request(method, request.params, request.timeout ?? 5000)
            .catch((error: unknown) => {
                // Errors reach the extension host as text, so say here that a
                // Workspace item can still open later.
                throw method === 'workspace_view' && error instanceof SessRequestTimeoutError
                    ? new Error(WORKSPACE_VIEW_LATE_MESSAGE)
                    : error;
            });
    }
    private async untilJdvRouteApplied(startBy: number): Promise<void> {
        // A route that R failed to apply is tried once more per open.
        let pending = this.bridge.pendingJdvRoute(undefined, true);
        while (pending && Date.now() < startBy) {
            let timer: NodeJS.Timeout | undefined;
            const expired = new Promise<void>((resolve) => {
                timer = setTimeout(resolve, startBy - Date.now());
            });
            try {
                await Promise.race([pending, expired]);
            } finally {
                clearTimeout(timer);
            }
            pending = this.bridge.pendingJdvRoute();
        }
    }
    replyInput(_reply: InputReply): Promise<void> {
        return Promise.reject(
            new Error(
                'Notebook console input is not supported by arf IPC. Use an ordinary R terminal.',
            ),
        );
    }
    replyClientRequest(id: string, reply: ClientReply): Promise<void> {
        this.bridge.reply(id, reply);
        return Promise.resolve();
    }
    interrupt(): Promise<void> {
        return this.frontend.interrupt();
    }
    async stop(options?: { force?: boolean }): Promise<void> {
        // Stop may arrive after the control endpoint opens but before R is spawned.
        this.startupJdv.abort();
        await this.startup;
        await this.frontend.stop(options?.force);
    }
    resizePlot(request: ResizePlotRequest): Promise<void> {
        this.graphics.resize(request);
        return Promise.resolve();
    }
    dispose(): Promise<void> {
        return (this.disposing ??= this.disposeRuntime());
    }
    private async disposeRuntime(): Promise<void> {
        this.closed = true;
        this.startupJdv.abort();
        this.listeners.clear();
        this.orderedOutput = [];
        this.orderedEvents.clear();
        this.bufferedBytes = 0;
        this.bufferedEventBytes = 0;
        let released = false;
        try {
            if (this.ownership === 'adopted') {
                // Best effort through the existing bridge, without evaluating user code or interrupting R.
                await this.bridge.request('interactive_stop', {}, 500).catch(() => undefined);
            }
            await this.frontend.dispose();
            released = true;
        } finally {
            this.graphics.dispose();
            this.bridge.dispose();
            // A managed R whose exit is unconfirmed may still use these files.
            if (released) {
                fs.rmSync(this.runtime, { recursive: true, force: true });
            }
        }
    }
    private runtimeEvent(message: Record<string, unknown>, channel?: string): void {
        if (this.closed || this.outputFailed) {
            return;
        }
        const executionId =
            typeof message.executionId === 'string' && message.executionId
                ? message.executionId
                : undefined;
        switch (message.type) {
            case 'event':
                if (channel === 'stdout' && Number.isSafeInteger(message.eventId)) {
                    this.orderedOutput.push({ eventId: Number(message.eventId) });
                    this.drainEvents();
                }
                break;
            case 'ready':
                this.capabilities.jdv = message.jdv === true;
                this.frontend.ready = true;
                this.capabilities.inspectionDeadline = this.frontend.callsInspection();
                this.emit({
                    type: 'ready',
                    capabilities: { ...this.capabilities },
                    metadata: {
                        rPid: Number(message.pid),
                        rVersion: String(message.version),
                        runtimeSessionId: String(message.sessionId),
                        rPath:
                            typeof message.rPath === 'string' ? message.rPath : this.options.rPath,
                        libraryPaths: Array.isArray(message.libraryPaths)
                            ? message.libraryPaths.map(String)
                            : [],
                    },
                });
                break;
            case 'started':
                this.frontend.markStarted();
                this.emit({ type: 'started', executionId });
                break;
            case 'flush':
                if (channel === 'stderr') {
                    this.stderrFlushed = true;
                    if (this.completion) {
                        this.finish(this.completion);
                    }
                }
                break;
            case 'finished':
                this.completion = message;
                if (this.ownership === 'managed' ? this.stderrFlushed : this.outputDrained) {
                    this.finish(message);
                }
                break;
            case 'stream':
                this.emit({
                    type: 'stream',
                    executionId,
                    text: typeof message.text === 'string' ? message.text : '',
                    channel: typeof message.channel === 'string' ? message.channel : 'stdout',
                    external: !executionId && this.options.frontend === 'arf',
                });
                break;
            case 'condition':
            case 'input':
            case 'display':
                this.emit({ type: message.type, data: message, executionId });
                break;
            case 'truncated':
                this.emit({ type: 'truncated', message: String(message.message), executionId });
                break;
            case 'notification': {
                // R encodes an empty list as []; task callbacks send notifications
                // such as workspace_updated without any parameters.
                const params = message.params;
                this.notification(
                    String(message.method),
                    object(Array.isArray(params) && !params.length ? {} : (params ?? {})),
                    executionId,
                );
                break;
            }
            case 'external':
                this.emit({
                    type: 'external',
                    code: typeof message.code === 'string' ? message.code : '# Terminal output',
                    success: Boolean(message.success),
                });
                break;
        }
    }
    private receive(message: Record<string, unknown>): void {
        if (this.closed || this.outputFailed) {
            return;
        }
        if (this.ownership === 'adopted') {
            this.runtimeEvent(message);
            return;
        }
        if (Number.isSafeInteger(message.eventId)) {
            const eventId = Number(message.eventId),
                event = object(message.event);
            const previous = this.orderedEvents.get(eventId);
            const bytes = Buffer.byteLength(JSON.stringify(event));
            this.bufferedEventBytes += bytes - (previous?.bytes ?? 0);
            this.orderedEvents.set(eventId, { event, bytes });
            this.drainEvents();
        }
    }
    private drainEvents(): void {
        while (this.orderedOutput.length) {
            const item = this.orderedOutput[0];
            if ('eventId' in item) {
                const event = this.orderedEvents.get(item.eventId);
                if (!event) {
                    break;
                }
                this.orderedOutput.shift();
                this.orderedEvents.delete(item.eventId);
                this.bufferedEventBytes -= event.bytes;
                this.runtimeEvent(event.event);
            } else {
                this.orderedOutput.shift();
                this.bufferedBytes -= Buffer.byteLength(item.text);
                this.emit({
                    type: 'stream',
                    text: item.text,
                    channel: 'stdout',
                    executionId: this.current,
                });
            }
        }
        if (
            this.bufferedBytes > 4 * 1024 * 1024 ||
            this.bufferedEventBytes > 16 * 1024 * 1024 ||
            this.orderedOutput.length > 1024 ||
            this.orderedEvents.size > 1024
        ) {
            this.outputFailed = true;
            this.orderedOutput = [];
            this.orderedEvents.clear();
            this.bufferedBytes = 0;
            this.bufferedEventBytes = 0;
            this.emit({
                type: 'unavailable',
                message:
                    'R output references missing Interactive events; restart the session before submitting more code.',
            });
        }
    }
    private finish(message: Record<string, unknown>): void {
        const executionId = String(message.executionId);
        if (this.current !== executionId) {
            return;
        }
        this.graphics.flush(executionId);
        this.frontend.finished(executionId);
        this.current = undefined;
        this.completion = undefined;
        this.emit({
            type: 'finished',
            executionId,
            state:
                message.state === 'success' || message.state === 'interrupted'
                    ? message.state
                    : 'error',
        });
    }
    private notification(
        method: string,
        params: Record<string, unknown>,
        executionId?: string,
    ): void {
        if (
            ['webview', 'page_viewer', 'browser'].includes(method) &&
            typeof params.url === 'string'
        ) {
            this.emit({
                type: 'display',
                executionId,
                data: /^https?:\/\//.test(params.url)
                    ? { kind: 'url', url: params.url }
                    : { kind: 'html', file: params.url },
            });
        } else if (method === 'workspace_updated') {
            this.emit({ type: 'workspaceChanged' });
        } else {
            this.emit({
                type: 'notification',
                method,
                params,
                executionId,
            });
        }
    }
}
