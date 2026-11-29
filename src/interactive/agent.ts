import { WebRFileError } from '../webr/filesystem';
import { WebRFileRequests } from './webRFiles';
import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomBytes, randomUUID } from 'crypto';
import { StringDecoder } from 'string_decoder';
import { localEndpoint, listenLocal } from './transport';
import { JsonLines } from './framing';
import { SessionJournal, atomicJson, retainedAssetIds } from './journal';
import { AssetStore } from './assets';
import {
    BackendEvent,
    BackendFactory,
    DispatchNotSentError,
    SessionBackend,
    StopRefusedError,
    VIEWER_OPENING_METHODS,
    inspectionMethod,
    isViewerInspection,
} from './backend';
import {
    AGENT_PROTOCOL,
    MAX_MESSAGE_BYTES,
    AgentConfig,
    AgentSnapshot,
    ExecutionRecord,
    SessionEvent,
    SessionManifest,
    object,
    submission,
    identifier,
    sessionLabel,
} from './protocol';
import { MessagePages, boundedJson } from './messagePages';
import { normalizeJdvDisplay } from './jdvTable';
import { isDeepStrictEqual } from 'node:util';
import { WorkspaceRefreshScheduler } from '../workspaceRefresh';

/**
 * Inspection failures that mean R never started the request: it waited too
 * long to start, or the client or arf did not queue it.
 */
const RETRYABLE_INSPECTION_FAILURES: ReadonlySet<unknown> = new Set([
    'queue_timeout',
    'overloaded',
    'queue_full',
]);

interface Client {
    socket: net.Socket;
    authenticated: boolean;
    subscribed: boolean;
    id: string;
    paging?: boolean;
    pages: MessagePages;
}
/** This process never imports vscode and is supervised independently of the editor. */
export class SessionAgent {
    private journal: SessionJournal;
    private assets: AssetStore;
    private clients = new Set<Client>();
    private lease?: {
        client: string;
        until: number;
        jdv?: { socket: net.Socket; address: string };
    };
    private leaseRevision = 0;
    private leaseTimer?: NodeJS.Timeout;
    private manifest: SessionManifest;
    // Retain the last successful write only while the backend is starting.
    private startupManifest: string | undefined = '';
    private backend: SessionBackend;
    private readonly fileRequests = new WebRFileRequests();
    private fileQueue = Promise.resolve();
    private fileOperations = 0;
    private fileLeaseRevision = 0;
    private unsubscribe: () => void;
    private servers: net.Server[] = [];
    private frontendRequests = new Map<number, string>();
    /**
     * jdv handles whose release a controller requested while R was busy, with
     * the number of failed attempts to release each.
     */
    private readonly pendingHandleCloses = new Map<string, number>();
    private closingHandles = false;
    private handleCloseTimer?: NodeJS.Timeout;
    private nextRequest = 1;
    private queue: string[] = [];
    private current?: string;
    private input?: Record<string, unknown>;
    private workspace?: Record<string, unknown>;
    private workspaceRefresh: WorkspaceRefreshScheduler<Record<string, unknown>>;
    private outputBytes = new Map<string, number>();
    private truncated = new Set<string>();
    private retentionWarnings = new Set<string>();
    private backendReady = false;
    private runtime: string;
    private closing?: Promise<void>;
    private stopped = false;
    private stopping = false;
    private stopRequest?: Promise<void>;
    /** The status that `stopping` masks, which a refused Stop restores. */
    private runtimeStatus: SessionManifest['status'] = 'starting';
    private dispatching = false;
    /** Retries a dispatch that could not reach R, without sending a cell twice. */
    private redispatchTimer?: NodeJS.Timeout;
    private redispatchDelay = 0;
    /** Resolves once the dispatch in flight has recorded the outcome it established. */
    private dispatchAttempt?: Promise<void>;
    /** Stops the dispatch in flight until its code is written. */
    private dispatchAbort?: AbortController;
    /** Whether the cell of the dispatch in flight was cancelled, rather than held for Stop. */
    private dispatchCancelled = false;
    private externalOutput: Record<string, unknown>[] = [];
    private externalBytes = 0;
    private externalTimer?: NodeJS.Timeout;

    constructor(
        private config: AgentConfig,
        factory: BackendFactory,
    ) {
        identifier(config.id);
        identifier(config.generation);
        this.runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'r-i-'));
        fs.chmodSync(this.runtime, 0o700);
        fs.mkdirSync(config.storage, { recursive: true, mode: 0o700 });
        this.journal = new SessionJournal(
            path.join(config.storage, config.generation),
            config.generation,
            config.maxJournalBytes,
        );
        this.assets = new AssetStore(
            path.join(config.storage, 'assets'),
            config.maxAssetBytes,
            () => retainedAssetIds(config.storage),
        );
        this.backend = factory(config);
        this.workspaceRefresh = new WorkspaceRefreshScheduler(
            async () => {
                const response = object(
                    await this.backend.inspect({
                        method: 'workspace',
                        params: { revision: this.workspace?.revision },
                        timeout: 2000,
                    }),
                );
                return response.unchanged ? this.workspace : response;
            },
            (workspace) => {
                if (!isDeepStrictEqual(workspace, this.workspace)) {
                    // Cache only a published workspace. If publishing fails,
                    // such as when the journal cannot be written, the next
                    // read asks for the last published revision and gets the
                    // whole workspace again instead of an unchanged reply.
                    this.event('workspace', workspace);
                    this.workspace = workspace;
                } else {
                    this.event('workspaceInvalidated', {});
                }
            },
            () =>
                !this.stopped &&
                !this.stopping &&
                this.backendReady &&
                !this.current &&
                this.manifest.capabilities.inspection !== false,
            undefined,
            // Unlike a terminal session's, the agent's workspace is not
            // refreshed when completions or documents read it, only after
            // executions, on notifications, and on a manual refresh. Retry an
            // inspection that failed, such as by timing out on a busy machine,
            // so the cache does not stay stale until one of those.
            {
                retryDelaysMs: [500, 2000, 5000],
                shouldRetry: (error) =>
                    // Without a deadline, as for an adopted session's socket,
                    // R keeps running an inspection after it times out, so a
                    // retry could queue another full scan of the workspace.
                    this.backend.capabilities.inspectionDeadline !== false &&
                    // Retry only an inspection that never started. One that
                    // started may have forced a promise in the global
                    // environment, and a retry would run its code again.
                    error instanceof Error &&
                    error.name === 'InspectionError' &&
                    RETRYABLE_INSPECTION_FAILURES.has((error as { kind?: unknown }).kind),
            },
        );
        this.manifest = {
            protocol: AGENT_PROTOCOL,
            id: config.id,
            generation: config.generation,
            label: config.label,
            host: os.hostname(),
            directory: config.directory,
            projectBundle: config.projectBundle,
            endpoint: localEndpoint(this.runtime, 'control.sock'),
            token: randomBytes(32).toString('hex'),
            agentPid: process.pid,
            provider: config.provider,
            backend: config.backend?.kind,
            ownership: this.backend.ownership,
            created: Date.now(),
            status: 'starting',
            capabilities: {
                ...this.backend.capabilities,
                persistent: true,
                history: true,
                rename: true,
                cancelQueued: true,
                assetStorage: true,
                // Stop never signals an adopted arf. Clients do not ask an
                // older agent, which would, to stop an adopted session.
                adoptedStop: true,
            },
            supervision: config.supervision,
        };
        // A previous agent's accepted/running work must never be replayed automatically.
        for (const entry of this.journal.executions.unfinished()) {
            if (entry.state === 'running' || entry.state === 'queued') {
                this.journal.update({ ...entry, state: 'unknown', ended: Date.now() });
            }
        }
        this.unsubscribe = this.backend.onEvent((event) => this.backendEvent(event));
    }

    async start(): Promise<SessionManifest> {
        try {
            await this.assets.start();
            if (this.stopped) {
                this.assets.close();
                throw new Error('Agent stopped during startup');
            }
            this.manifest.assetBase = this.assets.base;
            await this.listen(this.manifest.endpoint, (socket) => this.connectClient(socket));
            if (this.stopped) {
                throw new Error('Agent stopped during startup');
            }
            this.saveManifest();
            await this.backend.start();
            if (this.stopped) {
                throw new Error('Agent stopped during startup');
            }
            Object.assign(this.manifest.capabilities, this.backend.capabilities);
            // A ready event can publish this exact manifest before start() returns.
            if (JSON.stringify(this.manifest) !== this.startupManifest) {
                this.saveManifest();
            }
        } catch (error) {
            if (!this.stopped) {
                // The editor may already have opened the control endpoint. Save the
                // cause before closing its socket so it can diagnose the disconnect.
                this.manifest.startupError = error instanceof Error ? error.message : String(error);
                try {
                    this.saveManifest();
                } catch {
                    // A storage failure must still release the backend and report the original error.
                }
            }
            await this.close();
            throw error;
        } finally {
            this.startupManifest = undefined;
        }
        return this.manifest;
    }

    private async listen(endpoint: string, connect: (socket: net.Socket) => void): Promise<void> {
        const server = net.createServer(connect);
        this.servers.push(server);
        await listenLocal(server, endpoint);
    }

    private saveManifest(): void {
        atomicJson(path.join(this.config.storage, 'manifest.json'), this.manifest);
        if (this.startupManifest !== undefined) {
            this.startupManifest = JSON.stringify(this.manifest);
        }
    }

    private event(
        type: string,
        data: Record<string, unknown> = {},
        executionId?: string,
        durable = false,
    ): SessionEvent {
        if (this.stopped) {
            return {
                seq: this.journal.seq,
                generation: this.config.generation,
                type,
                data,
                executionId,
                time: Date.now(),
            };
        }
        const event = this.journal.append(type, data, executionId, durable);
        for (const client of this.clients) {
            if (client.subscribed) {
                this.send(client.socket, { event });
            }
        }
        return event;
    }

    private state(status: SessionManifest['status']): void {
        // A confirmed exit is final for this generation. Later events of a
        // cell still settle its record, but not the session's status.
        if (this.stopped || this.manifest.status === 'exited') {
            return;
        }
        if (status !== 'stopping') {
            this.runtimeStatus = status;
        }
        if (this.stopping && status !== 'exited') {
            status = 'stopping';
        }
        this.manifest.status = status;
        if (status === 'exited') {
            this.manifest.ended ??= Date.now();
            this.cancelQueued();
            this.input = undefined;
            // The handles ended with R.
            this.pendingHandleCloses.clear();
            clearTimeout(this.handleCloseTimer);
        }
        this.saveManifest();
        this.event('state', {
            status,
            rPid: this.manifest.rPid,
            rVersion: this.manifest.rVersion,
            ended: this.manifest.ended,
            rPath: this.manifest.rPath,
            libraryPaths: this.manifest.libraryPaths,
            webRPackageRevision: this.manifest.webRPackageRevision,
            runtimeSessionId: this.manifest.runtimeSessionId,
            capabilities: this.manifest.capabilities,
        });
    }

    private send(socket: net.Socket, message: unknown): void {
        if (socket.destroyed) {
            return;
        }
        if (socket.writableLength > 8 * 1024 * 1024) {
            socket.destroy();
            return;
        }
        let encoded = boundedJson(message);
        if (Buffer.byteLength(encoded) > MAX_MESSAGE_BYTES) {
            const client = [...this.clients].find((entry) => entry.socket === socket);
            const value = message as { id?: number; result?: unknown; event?: SessionEvent };
            if (client?.paging) {
                try {
                    encoded = value.event
                        ? JSON.stringify({ eventPage: client.pages.retain(value.event) })
                        : JSON.stringify({
                              id: value.id,
                              resultPage: client.pages.retain(value.result),
                          });
                } catch (error) {
                    if (value.id !== undefined) {
                        encoded = JSON.stringify({ id: value.id, error: String(error) });
                    } else {
                        socket.destroy();
                        return;
                    }
                }
            } else if (value.id !== undefined) {
                encoded = JSON.stringify({
                    id: value.id,
                    error: 'Response exceeds the message limit; update vscode-R to read paged snapshots',
                });
            } else {
                socket.destroy();
                return;
            }
        }
        socket.write(encoded + '\n');
    }

    private connectClient(socket: net.Socket): void {
        const client: Client = {
            socket,
            authenticated: false,
            subscribed: false,
            id: '',
            pages: new MessagePages(),
        };
        this.clients.add(client);
        const authTimer = setTimeout(() => {
            if (!client.authenticated) {
                socket.destroy();
            }
        }, 5000);
        const parser = new JsonLines((message) => {
            void this.handleClient(client, message).catch((error) => {
                this.send(socket, {
                    id: message.id,
                    error: error instanceof Error ? error.message : String(error),
                });
            });
        });
        socket.on('data', (chunk: Buffer) => {
            try {
                parser.push(chunk);
            } catch {
                socket.destroy();
            }
        });
        socket.on('error', () => socket.destroy());
        socket.on('close', () => {
            clearTimeout(authTimer);
            this.clients.delete(client);
            this.fileRequests.disconnect(client);
            if (this.lease?.jdv?.socket === socket) {
                this.lease.jdv = undefined;
                this.publishLease();
            }
            if (this.manifest.status === 'exited' && !this.clients.size && !this.stopped) {
                this.closeAfterExit(true);
            }
            // Keep the lease briefly for reconnect; accepted executions keep running.
        });
    }

    private publishLease(lostClient?: string): void {
        const revision = ++this.leaseRevision;
        const jdv = this.lease?.jdv;
        this.backend.setJdvRoute?.(revision, jdv?.address);
        if (lostClient !== undefined) {
            for (const client of this.clients) {
                if (client.authenticated && client.id === lostClient && !client.socket.destroyed) {
                    this.send(client.socket, { control: false, leaseRevision: revision });
                }
            }
        }
    }

    /**
     * A row-count hint names the listener whose view it describes. It is sent
     * live to the window that owns that listener and never journaled, so the
     * listener address does not reach the persistent history.
     */
    private sendRowCountHint(params: Record<string, unknown>): void {
        const jdv = this.lease?.jdv;
        if (jdv && params.address === jdv.address && !jdv.socket.destroyed) {
            this.send(jdv.socket, { hint: { method: 'jdv/rowCount', params } });
        }
    }

    // Queued file operations and paged uploads belong to a continuous controller
    // lease. Renewing that lease or changing its jdv listener preserves both.
    private invalidateFileLease(owner?: string): void {
        this.fileLeaseRevision++;
        for (const client of this.clients) {
            if (client.authenticated && client.id === owner) {
                this.fileRequests.disconnect(client);
            }
        }
    }

    private renewLease(): void {
        const lease = this.lease!;
        lease.until = Date.now() + 60000;
        clearTimeout(this.leaseTimer);
        this.leaseTimer = setTimeout(() => {
            this.invalidateFileLease(lease.client);
            this.lease = undefined;
            this.publishLease(lease.client);
        }, 60000);
        this.leaseTimer.unref();
    }

    private requireControl(client: Client): void {
        if (!this.lease || this.lease.client !== client.id || this.lease.until < Date.now()) {
            throw new Error(
                'This window is observing the session. Take control before changing it.',
            );
        }
        this.renewLease();
    }

    private async handleClient(client: Client, request: Record<string, unknown>): Promise<void> {
        if (typeof request.id !== 'number' || typeof request.method !== 'string') {
            throw new Error('Invalid request');
        }
        const params = object(request.params ?? {});
        client.pages.expire();
        if (!client.authenticated) {
            if (
                request.method !== 'hello' ||
                params.token !== this.manifest.token ||
                params.protocol !== AGENT_PROTOCOL
            ) {
                client.socket.destroy();
                return;
            }
            client.id = identifier(params.clientId);
            client.authenticated = true;
            client.paging = params.paging === true;
            this.send(client.socket, { id: request.id, result: this.manifest });
            return;
        }
        if (params.generation !== this.manifest.generation) {
            throw new Error('R session generation changed; reconnect before executing');
        }
        let result: unknown = true;
        switch (request.method) {
            case 'messagePage':
                result = client.pages.read(String(params.token), Number(params.offset));
                break;
            case 'claim': {
                // An editor that predates lease revisions cannot receive the
                // controller's jdv route, so it must not take control.
                if (params.leaseRevision !== true) {
                    throw new Error(
                        'This window runs an older version of the R extension. Reload the window before taking control of this session.',
                    );
                }
                const previous = this.lease;
                if (
                    !this.lease ||
                    this.lease.until < Date.now() ||
                    previous?.client === client.id ||
                    params.force === true ||
                    ![...this.clients].some(
                        (other) =>
                            other.authenticated &&
                            other.id === previous?.client &&
                            !other.socket.destroyed,
                    )
                ) {
                    const address = params.jdvAddress;
                    if (address !== undefined && (typeof address !== 'string' || !address.trim())) {
                        throw new Error('Invalid jdv listener address');
                    }
                    const sameWindow = previous?.client === client.id;
                    if (!sameWindow || previous.until < Date.now()) {
                        this.invalidateFileLease(previous?.client);
                    }
                    this.lease = {
                        client: client.id,
                        until: 0,
                        // Helper connections can renew control without replacing the listener.
                        jdv:
                            address !== undefined
                                ? { socket: client.socket, address }
                                : sameWindow
                                  ? previous.jdv
                                  : undefined,
                    };
                    this.renewLease();
                    if (!sameWindow || this.lease.jdv !== previous?.jdv) {
                        this.publishLease(sameWindow ? undefined : previous?.client);
                    }
                } else {
                    result = false;
                }
                result = { accepted: result, leaseRevision: this.leaseRevision };
                break;
            }
            case 'heartbeat':
                if (this.lease?.client === client.id && this.lease.until >= Date.now()) {
                    this.renewLease();
                }
                result = {
                    status: this.manifest.status,
                    control: this.lease?.client === client.id && this.lease.until >= Date.now(),
                    leaseRevision: this.leaseRevision,
                    queued: this.queue.length,
                };
                break;
            case 'history': {
                const query = typeof params.query === 'string' ? params.query.slice(0, 1000) : '';
                const before = params.before ?? Number.MAX_SAFE_INTEGER;
                if (!Number.isSafeInteger(before) || Number(before) < 1) {
                    throw new Error('Invalid history cursor');
                }
                result = this.journal.executions.history(query, Number(before));
                break;
            }
            case 'rename': {
                this.requireControl(client);
                const label = sessionLabel(params.label);
                const config = { ...this.config, label };
                atomicJson(path.join(config.storage, 'config.json'), config);
                this.config = config;
                this.manifest.label = label;
                this.saveManifest();
                this.event('session', { label });
                result = label;
                break;
            }
            case 'cancelQueued':
                this.requireControl(client);
                result = this.cancelQueued();
                break;
            case 'snapshot': {
                const recent = this.journal.recent(
                    Math.max(1, Math.min(Number(params.limit) || 50, this.config.historyLimit)),
                    this.current,
                );
                // Bound historical output while preserving active code whose JSON
                // escapes exceed the allowance. send() pages the complete envelope.
                let size = 0;
                const executions: ExecutionRecord[] = [];
                for (const record of recent.executions
                    .slice()
                    .sort((a, b) =>
                        a.id === this.current ? -1 : b.id === this.current ? 1 : b.order - a.order,
                    )) {
                    const bytes = Buffer.byteLength(JSON.stringify(record));
                    if (record.id !== this.current && size + bytes > 1400 * 1024) {
                        break;
                    }
                    size += bytes;
                    executions.push(record);
                }
                executions.sort((a, b) => a.order - b.order);
                const ids = new Set(executions.map((record) => record.id));
                const events: SessionEvent[] = [];
                for (const event of recent.events.slice().reverse()) {
                    if (!event.executionId || !ids.has(event.executionId)) {
                        continue;
                    }
                    size += Buffer.byteLength(JSON.stringify(event));
                    if (size > 3 * 1024 * 1024) {
                        break;
                    }
                    events.unshift(event);
                }
                result = {
                    manifest: this.manifest,
                    seq: this.journal.seq,
                    executions,
                    events,
                    workspace: this.workspace,
                    input: this.input,
                    truncated: executions
                        .filter(
                            (record) =>
                                !events.some(
                                    (event) =>
                                        event.type === 'accepted' &&
                                        event.executionId === record.id,
                                ),
                        )
                        .map((record) => record.id),
                } satisfies AgentSnapshot;
                break;
            }
            case 'subscribe': {
                const after = Number(params.after ?? 0);
                if (!Number.isSafeInteger(after) || after < 0) {
                    throw new Error('Invalid event cursor');
                }
                const replay = this.journal.replay(after, 500);
                replay.events = replay.events.map((event) => {
                    if (
                        (event.type === 'clientRequest' &&
                            !this.frontendRequests.has(Number(event.data.id))) ||
                        (event.type === 'input' && event.data.inputId !== this.input?.inputId)
                    ) {
                        return { ...event, type: 'noop', data: {} };
                    }
                    return event;
                });
                this.send(client.socket, { id: request.id, result: replay });
                client.subscribed =
                    !replay.reset && (replay.events.at(-1)?.seq ?? after) >= replay.seq;
                return;
            }
            case 'submit': {
                this.requireControl(client);
                if (
                    this.stopping ||
                    this.manifest.status === 'exited' ||
                    this.manifest.status === 'unknown'
                ) {
                    throw new Error('R is not available');
                }
                const accepted = this.journal.accept(submission(params.submission));
                result = accepted.record;
                if (!accepted.duplicate) {
                    this.event('accepted', { record: accepted.record }, accepted.record.id, true);
                    this.queue.push(accepted.record.id);
                    void this.pump();
                }
                break;
            }
            case 'execution':
                result = this.journal.executions.get(identifier(params.id)) ?? null;
                break;
            case 'cancel': {
                this.requireControl(client);
                const id = identifier(params.id);
                const record = this.journal.executions.get(id);
                if (record?.state !== 'queued' || this.current === id) {
                    throw new Error('Only undispatched queued executions can be cancelled');
                }
                this.queue = this.queue.filter((entry) => entry !== id);
                this.finish(record, 'cancelled');
                break;
            }
            case 'interrupt':
                this.requireControl(client);
                if (this.backend.capabilities.interrupt === false) {
                    throw new Error('This runtime does not support interruption');
                }
                if (params.id && params.id !== this.current) {
                    throw new Error('Execution is no longer running');
                }
                // Only a submission is interrupted. An inspection stops by itself
                // at its execution deadline, where the runtime supports one, so
                // it is not an interrupt target; the backend rejects the request
                // when nothing has been submitted.
                await this.backend.interrupt();
                break;
            case 'input':
                this.requireControl(client);
                if (
                    !this.input ||
                    params.id !== this.input.inputId ||
                    params.executionId !== this.input.executionId
                ) {
                    throw new Error('Input request is no longer active');
                }
                if (
                    typeof params.value !== 'string' ||
                    /[\r\n\0]/.test(params.value) ||
                    Buffer.byteLength(params.value) > Number(this.input.maxLength ?? 4094)
                ) {
                    throw new Error('Input must be a single line');
                }
                await this.backend.replyInput({ value: params.value });
                this.input = undefined;
                this.state('busy');
                break;
            case 'inspect': {
                const request = {
                    method: inspectionMethod(params.method),
                    params: object(params.params ?? {}),
                    timeout: 5000,
                };
                if (
                    this.backend.capabilities.inspection === false &&
                    !(this.backend.capabilities.viewerInspection && isViewerInspection(request))
                ) {
                    throw new Error('This runtime does not support inspection');
                }
                if (request.method === 'workspace') {
                    if (!this.current) {
                        await this.refreshWorkspace();
                    }
                    result = this.workspace ?? {};
                    break;
                }
                const { method } = request;
                if (method === 'webr_handle_open' && !this.backend.capabilities.viewerInspection) {
                    throw new Error('This runtime does not support webR viewer handles');
                }
                // Opening a viewer and closing a handle change what every client
                // of the session sees, while reading a page does not.
                if (
                    method === 'webr_handle_open' ||
                    method === 'workspace_view' ||
                    method === 'jdv_open_viewer' ||
                    method === 'jdv_handle_close'
                ) {
                    this.requireControl(client);
                }
                if (this.current) {
                    // A cleared output must not keep its value alive. R releases
                    // the handle once it is idle, before the next cell runs.
                    const handle = request.params.handle_id;
                    if (method === 'jdv_handle_close' && typeof handle === 'string') {
                        this.pendingHandleCloses.set(handle, 0);
                        result = true;
                        break;
                    }
                    throw new Error('R is busy; cached data remains available. Retry when idle.');
                }
                const inspectionParams = object(params.params ?? {});
                if (method === 'jdv_open_viewer' || method === 'workspace_view') {
                    delete inspectionParams.address;
                    delete inspectionParams.jdv_revision;
                    delete inspectionParams.jdv_address;
                }
                // A viewer opened after control moved, even back to this
                // window, would use a route the request did not wait for.
                // Reading is not affected by who controls the session.
                const leaseRevision = this.leaseRevision;
                result = await this.backend.inspect({
                    method,
                    params: inspectionParams,
                    timeout: 5000,
                    current: VIEWER_OPENING_METHODS.has(method)
                        ? () => this.leaseRevision === leaseRevision
                        : undefined,
                });
                break;
            }
            case 'webRFiles': {
                const files = this.backend.webRFiles;
                if (
                    !files ||
                    !this.backendReady ||
                    this.stopping ||
                    this.stopped ||
                    this.current ||
                    this.fileOperations >= 32
                ) {
                    throw new WebRFileError(
                        'Unavailable',
                        'The webR session is busy, closed, or does not support files.',
                    );
                }
                this.fileOperations++;
                const leaseRevision = this.fileLeaseRevision;
                const operation = this.fileQueue.then(() => {
                    if (
                        !this.clients.has(client) ||
                        !this.backendReady ||
                        this.stopping ||
                        this.stopped
                    ) {
                        throw new WebRFileError('Unavailable', 'The webR session is unavailable.');
                    }
                    return this.fileRequests.handle(client, files, params, () => {
                        if (!this.clients.has(client)) {
                            throw new WebRFileError('Unavailable', 'The client disconnected.');
                        }
                        if (leaseRevision !== this.fileLeaseRevision) {
                            throw new WebRFileError(
                                'NoPermissions',
                                'Control changed during the webR file operation.',
                            );
                        }
                        try {
                            this.requireControl(client);
                        } catch {
                            throw new WebRFileError(
                                'NoPermissions',
                                'Take control of the session to change its files.',
                            );
                        }
                    });
                });
                this.fileQueue = operation.then(
                    () => {},
                    () => {},
                );
                try {
                    result = await operation;
                } finally {
                    this.fileOperations--;
                    if (!this.fileOperations) {
                        void this.pump();
                    }
                }
                break;
            }
            case 'asset': {
                result = this.assets.read(String(params.id), 2 * 1024 * 1024).toString('base64');
                break;
            }
            case 'assetStorage':
                if (params.limitBytes !== undefined) {
                    this.requireControl(client);
                    this.assets.setLimit(Number(params.limitBytes));
                    this.config.maxAssetBytes = this.assets.stats().limitBytes;
                    atomicJson(path.join(this.config.storage, 'config.json'), this.config);
                }
                if (params.compact === true) {
                    this.requireControl(client);
                    result = this.assets.compact();
                } else {
                    result = this.assets.stats();
                }
                break;
            case 'resize':
                this.requireControl(client);
                if (this.current) {
                    throw new Error('R is busy; the retained plot can be scaled locally');
                }
                if (typeof params.device !== 'string' || typeof params.plot !== 'number') {
                    throw new Error('Invalid plot');
                }
                if (!this.backend.resizePlot || !this.backend.capabilities.plotResize) {
                    throw new Error('Live plot resizing is unavailable');
                }
                await this.backend.resizePlot({
                    device: params.device,
                    plot: params.plot,
                    width: Math.max(100, Math.min(4096, Number(params.width) || 800)),
                    height: Math.max(100, Math.min(4096, Number(params.height) || 600)),
                });
                break;
            case 'clientReply': {
                this.requireControl(client);
                const pending = this.frontendRequests.get(Number(params.id));
                if (pending) {
                    this.frontendRequests.delete(Number(params.id));
                    await this.backend.replyClientRequest(pending, {
                        error: params.error
                            ? typeof params.error === 'string'
                                ? params.error
                                : JSON.stringify(params.error)
                            : undefined,
                        result: params.result,
                    });
                }
                break;
            }
            case 'detach':
                client.subscribed = false;
                if (this.lease?.client === client.id) {
                    this.invalidateFileLease(client.id);
                    this.lease = undefined;
                    clearTimeout(this.leaseTimer);
                    this.publishLease(client.id);
                }
                break;
            case 'stop':
                this.requireControl(client);
                await this.stopWorker();
                break;
            case 'shutdown':
                this.requireControl(client);
                if (this.manifest.status !== 'exited') {
                    throw new Error('Stop R before shutting down its agent');
                }
                this.send(client.socket, { id: request.id, result: true });
                setTimeout(() => this.closeAfterExit(false), 100);
                return;
            default:
                throw new Error(`Unknown agent method: ${request.method}`);
        }
        this.send(client.socket, { id: request.id, result });
    }

    private backendEvent(event: BackendEvent): void {
        if (this.stopped) {
            return;
        }
        try {
            this.handleBackendEvent(event);
        } catch (error) {
            // Storage failures must never stop draining runtime output.
            if (event.type === 'display' || event.type === 'widget') {
                const key = event.executionId ?? 'session';
                if (this.retentionWarnings.has(key)) {
                    return;
                }
                this.retentionWarnings.add(key);
                if (this.retentionWarnings.size > 1000) {
                    this.retentionWarnings.delete(
                        this.retentionWarnings.values().next().value as string,
                    );
                }
            }
            process.stderr.write(`Interactive event error: ${String(error)}\n`);
            try {
                this.event(
                    'truncated',
                    { message: `Output could not be retained: ${String(error)}` },
                    event.executionId,
                );
            } catch {
                this.runtimeStatus = this.manifest.status = 'unknown';
            }
        }
    }

    private handleBackendEvent(event: BackendEvent): void {
        const executionId = event.executionId;
        switch (event.type) {
            case 'metadata':
                Object.assign(this.manifest, event.metadata);
                this.saveManifest();
                break;
            case 'ready':
                if (this.manifest.status === 'exited') {
                    break;
                }
                this.backendReady = true;
                Object.assign(this.manifest, event.metadata);
                Object.assign(this.manifest.capabilities, event.capabilities);
                this.state('idle');
                void this.refreshWorkspace();
                void this.pump();
                break;
            case 'started': {
                const record = executionId && this.journal.executions.get(executionId);
                if (!record || this.current !== executionId || record.started) {
                    break;
                }
                this.journal.update({ ...record, state: 'running', started: Date.now() });
                this.event('started', { order: record.order }, executionId, true);
                this.state('busy');
                break;
            }
            case 'stream':
                if (event.external) {
                    if (this.externalBytes < this.config.maxOutputBytes) {
                        this.externalOutput.push({ text: event.text, channel: event.channel });
                        this.externalBytes += Buffer.byteLength(event.text);
                    }
                    this.externalTimer ??= setTimeout(() => this.flushExternal(), 100);
                } else {
                    this.stream(event.text, event.channel, executionId);
                }
                break;
            case 'condition':
                this.event('condition', event.data, executionId);
                break;
            case 'truncated':
                this.event('truncated', { message: event.message }, executionId);
                break;
            case 'input':
                this.input = { ...event.data, executionId: executionId ?? this.current };
                this.event('input', this.input, executionId);
                this.state('input');
                break;
            case 'widget':
                this.display(
                    { kind: 'html', asset: this.assets.importHtmlFiles(event.files) },
                    executionId,
                );
                break;
            case 'display':
                this.display(event.data, executionId);
                break;
            case 'notification':
                if (event.method === 'webR/view' && this.backend.capabilities.viewerInspection) {
                    // View() is a live editor action. Never save it in the journal or replay it to another window.
                    const owner = [...this.clients].find(
                        (client) =>
                            client.authenticated &&
                            client.subscribed &&
                            client.id === this.lease?.client &&
                            !client.socket.destroyed,
                    );
                    if (owner) {
                        this.send(owner.socket, {
                            hint: { method: event.method, params: event.params },
                        });
                    }
                    break;
                }
                if (event.method === 'jdv/rowCount') {
                    this.sendRowCountHint(event.params);
                    break;
                }
                this.event(event.type, { method: event.method, params: event.params }, executionId);
                break;
            case 'workspaceChanged':
                this.workspaceRefresh.invalidate(25);
                break;
            case 'clientRequest': {
                const id = this.nextRequest++;
                this.frontendRequests.set(id, event.id);
                this.event(
                    'clientRequest',
                    { id, method: event.method, params: event.params },
                    executionId,
                );
                break;
            }
            case 'clientRequestExpired':
                for (const [id, backendId] of this.frontendRequests) {
                    if (backendId === event.id) {
                        this.frontendRequests.delete(id);
                    }
                }
                break;
            case 'finished': {
                const record = executionId && this.journal.executions.get(executionId);
                if (!record || this.current !== executionId) {
                    break;
                }
                this.finish(record, event.state);
                this.state(this.backendReady ? 'idle' : 'unknown');
                void this.refreshWorkspace().finally(() => {
                    void this.pump();
                });
                break;
            }
            case 'external':
                this.flushExternal(event.code, event.success);
                void this.refreshWorkspace();
                break;
            case 'warning':
            case 'error':
                this.event(event.type === 'warning' ? 'agentWarning' : 'agentError', {
                    message: event.message,
                });
                break;
            case 'provider':
                this.event('provider', event.data);
                break;
            case 'unavailable':
                if (this.manifest.status === 'exited') {
                    break;
                }
                this.backendReady = false;
                this.workspaceRefresh.invalidate();
                if (this.current) {
                    this.uncertain(this.current, event.message);
                }
                this.state('unknown');
                break;
            case 'exit': {
                this.backendReady = false;
                this.event('exit', { code: event.code, signal: event.signal });
                const current = this.current && this.journal.executions.get(this.current);
                // A cell whose dispatch is in flight may not have been sent;
                // the dispatch settles its outcome.
                if (current && !(this.dispatching && current.state === 'queued')) {
                    this.finish(current, 'unknown');
                }
                this.state('exited');
                // A Stop whose exit came after its caller left, such as from
                // Stop Selected, ends the agent as the last client would have.
                if (this.stopping && !this.clients.size) {
                    this.closeAfterExit(true);
                }
                break;
            }
        }
    }

    private flushExternal(code?: string, success = true): void {
        clearTimeout(this.externalTimer);
        this.externalTimer = undefined;
        if (this.stopped || (!code && !this.externalOutput.length)) {
            return;
        }
        // Some frontends cannot report terminal execution boundaries. Preserve their
        // output without claiming to know the source or execution boundary.
        const record = this.journal.accept({
            id: randomUUID(),
            code: code ?? '# Output from attached R terminal (source unavailable)',
        }).record;
        this.event('accepted', { record, origin: 'terminal' }, record.id, true);
        for (const output of this.externalOutput) {
            this.stream(String(output.text), String(output.channel), record.id);
        }
        this.externalOutput = [];
        this.externalBytes = 0;
        this.finish(record, success ? 'success' : 'error');
    }

    private stream(text: string, channel: string, executionId?: string): void {
        const key = executionId ?? 'session';
        const previous = this.outputBytes.get(key) ?? 0;
        const remaining = this.config.maxOutputBytes - previous;
        if (remaining <= 0) {
            if (!this.truncated.has(key)) {
                this.truncated.add(key);
                this.event(
                    'truncated',
                    { message: 'Output exceeded the configured per-execution limit.' },
                    executionId,
                );
            }
            return;
        }
        const bytes = Buffer.from(text);
        this.outputBytes.set(key, previous + bytes.length);
        // Bound event sizes even for a single very large console write.
        const decoder = new StringDecoder('utf8');
        for (let start = 0; start < Math.min(bytes.length, remaining); start += 32768) {
            this.event(
                'stream',
                {
                    text: decoder.write(bytes.subarray(start, Math.min(start + 32768, remaining))),
                    channel,
                },
                executionId,
            );
        }
        if (bytes.length > remaining) {
            this.event(
                'truncated',
                { message: 'Output exceeded the configured per-execution limit.' },
                executionId,
            );
            this.truncated.add(key);
        }
    }

    private display(data: Record<string, unknown>, executionId?: string): void {
        // A jdv handle's descriptor and first page become the renderer's table or list data.
        data = normalizeJdvDisplay(data);
        const display: Record<string, unknown> = {
            ...data,
            displayId: typeof data.displayId === 'string' ? data.displayId : randomUUID(),
        };
        if (data.kind === 'plot' && typeof data.svg === 'string') {
            display.svg = this.assets.put(data.svg, '.svg');
        }
        if (data.kind === 'html' && typeof data.file === 'string') {
            display.asset = this.assets.importHtml(data.file);
            delete display.file;
        }
        if (data.kind === 'image' && typeof data.data === 'string') {
            display.asset = this.assets.put(
                Buffer.from(data.data, 'base64'),
                data.mime === 'image/png' ? '.png' : '.svg',
            );
            delete display.data;
        }
        if (Buffer.byteLength(JSON.stringify(display)) > 2 * 1024 * 1024) {
            if (typeof data.handleId === 'string') {
                void this.backend
                    .inspect({
                        method: 'jdv_handle_close',
                        params: { handle_id: data.handleId },
                        timeout: 5000,
                    })
                    .catch(() => undefined);
            }
            this.event(
                'truncated',
                {
                    message:
                        'Rich output exceeds 2 MiB; display a smaller preview or save it to a file.',
                },
                executionId,
            );
            return;
        }
        this.event('display', display, executionId);
    }

    private async refreshWorkspace(): Promise<void> {
        this.workspaceRefresh.invalidate();
        await this.workspaceRefresh.ensure();
    }

    private cancelQueued(): number {
        const sending = this.current && this.journal.executions.get(this.current);
        // Only a dispatch in flight may still not have written the cell. Once
        // it has settled, a cell that is still queued was sent and waits for R
        // to report that it started.
        if (sending && sending.state === 'queued' && this.dispatchAbort) {
            this.dispatchCancelled = true;
            this.dispatchAbort.abort();
        }
        const queued = this.queue.splice(0);
        for (const id of queued) {
            const record = this.journal.executions.get(id);
            if (record?.state === 'queued') {
                this.finish(record, 'cancelled');
            }
        }
        return queued.length;
    }

    private finish(record: ExecutionRecord, state: ExecutionRecord['state']): void {
        if (this.stopped) {
            return;
        }
        const final = { ...record, state, ended: Date.now() };
        this.journal.update(final);
        this.event('finished', { state, record: final }, record.id, true);
        if (this.current === record.id) {
            this.current = undefined;
            this.input = undefined;
        }
    }

    private async pump(closeHandles = true): Promise<void> {
        if (
            this.stopped ||
            this.stopping ||
            !this.backendReady ||
            this.dispatching ||
            this.closingHandles ||
            this.redispatchTimer ||
            this.fileOperations ||
            this.current ||
            this.manifest.status === 'exited' ||
            this.manifest.status === 'unknown'
        ) {
            return;
        }
        if (closeHandles && this.pendingHandleCloses.size) {
            this.closingHandles = true;
            try {
                await this.closePendingHandles();
            } finally {
                this.closingHandles = false;
            }
            // A release that failed is retried shortly, or before the next cell,
            // but not at once, so that it cannot hold up the queue.
            if (this.pendingHandleCloses.size && !this.stopped && !this.exited()) {
                clearTimeout(this.handleCloseTimer);
                this.handleCloseTimer = setTimeout(() => {
                    this.handleCloseTimer = undefined;
                    void this.pump();
                }, 1000);
            }
            void this.pump(false);
            return;
        }
        if (!this.queue.length) {
            return;
        }
        const id = this.queue.shift()!;
        const record = this.journal.executions.get(id)!;
        if (record.state !== 'queued') {
            void this.pump(closeHandles);
            return;
        }
        this.current = id;
        this.dispatching = true;
        const abort = new AbortController();
        this.dispatchAbort = abort;
        const attempt = this.backend.dispatch(record, {
            signal: abort.signal,
        });
        let settled!: () => void;
        this.dispatchAttempt = new Promise((resolve) => {
            settled = resolve;
        });
        try {
            await attempt;
            this.redispatchDelay = 0;
            if (this.current === id && this.exited()) {
                // R exited without reporting the outcome of the sent cell.
                this.finish(record, 'unknown');
            }
        } catch (error) {
            if (this.stopped || this.current !== id) {
                return;
            }
            if (error instanceof DispatchNotSentError) {
                if (this.dispatchCancelled) {
                    // The cell was cancelled, by request, Stop or exit, before
                    // it was written.
                    this.finish(record, 'cancelled');
                    return;
                }
                // R has not received the cell, so it stays first in the queue.
                this.current = undefined;
                this.queue.unshift(id);
                // A cell held for Stop runs again if Stop is refused; one that
                // could not reach R waits until the session can be reached.
                if (!abort.signal.aborted) {
                    this.scheduleRedispatch(error.message);
                }
                return;
            }
            if (this.exited()) {
                this.finish(record, 'unknown');
                return;
            }
            this.uncertain(id, String(error));
            this.state('unknown');
            // Keep current until completion or confirmed process exit establishes the outcome.
        } finally {
            this.dispatching = false;
            this.dispatchAttempt = undefined;
            this.dispatchAbort = undefined;
            this.dispatchCancelled = false;
            settled();
            if (!this.current) {
                void this.pump();
            }
        }
    }

    private async closePendingHandles(): Promise<void> {
        for (const [handle, failures] of Array.from(this.pendingHandleCloses)) {
            if (this.stopped || this.exited()) {
                return;
            }
            try {
                await this.backend.inspect({
                    method: 'jdv_handle_close',
                    params: { handle_id: handle },
                    timeout: 5000,
                });
                this.pendingHandleCloses.delete(handle);
            } catch {
                // Closing is idempotent. A handle that keeps failing is left to
                // the bounded handle registry in R and to the end of the session.
                if (failures + 1 >= 3) {
                    this.pendingHandleCloses.delete(handle);
                } else if (this.pendingHandleCloses.has(handle)) {
                    this.pendingHandleCloses.set(handle, failures + 1);
                }
            }
        }
    }

    /** Read after an await, where a status checked before it may have changed. */
    private exited(): boolean {
        return this.manifest.status === 'exited';
    }

    private scheduleRedispatch(message: string): void {
        if (!this.redispatchDelay) {
            this.event('agentWarning', {
                message: `${message}. Queued code will run once R can be reached again.`,
            });
        }
        this.redispatchDelay = Math.min(Math.max(this.redispatchDelay * 2, 500), 30000);
        this.redispatchTimer = setTimeout(() => {
            this.redispatchTimer = undefined;
            void this.pump();
        }, this.redispatchDelay);
    }

    private uncertain(id: string, message: string): void {
        this.event('condition', { kind: 'error', message }, id);
        this.journal.update({ ...this.journal.executions.get(id)!, state: 'unknown' });
        this.event('uncertain', { record: this.journal.executions.get(id) }, id, true);
    }

    /** Overlapping Stop requests share the outcome of the one in flight. */
    private stopWorker(): Promise<void> {
        if (this.stopRequest) {
            return this.stopRequest;
        }
        if (this.manifest.status === 'exited') {
            return Promise.resolve();
        }
        if (this.stopping) {
            // An accepted shutdown has outlived its exit deadline; the process
            // monitor reports the exit once it happens.
            return Promise.reject(new Error('Stop was requested, but R has not exited yet'));
        }
        return (this.stopRequest = this.runStop().finally(() => {
            this.stopRequest = undefined;
        }));
    }

    private async runStop(): Promise<void> {
        this.stopping = true;
        this.state('stopping');
        // A cell still being sent is held, so that it is not written while R
        // is asked to stop; it is cancelled with the queue unless Stop is refused.
        this.dispatchAbort?.abort();
        try {
            await this.backend.stop();
        } catch (error) {
            if (error instanceof StopRefusedError) {
                // Nothing was stopped: keep the queue and continue as before,
                // including a workspace refresh deferred while stopping.
                this.stopping = false;
                this.state(this.runtimeStatus);
                void this.workspaceRefresh.ensure().finally(() => {
                    void this.pump();
                });
                throw error;
            }
            this.cancelQueued();
            throw error;
        }
        this.cancelQueued();
    }

    /**
     * Closes the agent after R has exited, once a dispatch in flight has
     * recorded whether its cell was sent. A cell whose outcome is still not
     * established after 5 s is recorded as unknown as the agent closes.
     * Closing because no client remains is skipped if a client has connected
     * meanwhile, and the cell is then left to its dispatch; a requested
     * shutdown always closes.
     */
    private closeAfterExit(unattended: boolean): void {
        const deadline = new Promise((resolve) => setTimeout(resolve, 5000).unref());
        void Promise.race([this.dispatchAttempt, deadline])
            .then(() => {
                if (unattended && this.clients.size) {
                    // The agent stays open, so a dispatch in flight still records
                    // whether its cell was sent.
                    return;
                }
                const current = this.current && this.journal.executions.get(this.current);
                if (current && !this.stopped) {
                    this.finish(current, 'unknown');
                }
                return this.close();
            })
            .catch((error) => process.stderr.write(String(error) + '\n'));
    }

    close(): Promise<void> {
        if (this.closing) {
            return this.closing;
        }
        this.stopped = true;
        this.workspaceRefresh.dispose();
        this.unsubscribe();
        clearTimeout(this.externalTimer);
        clearTimeout(this.leaseTimer);
        clearTimeout(this.redispatchTimer);
        clearTimeout(this.handleCloseTimer);
        this.assets.close();
        for (const client of this.clients) {
            client.socket.destroy();
        }
        for (const server of this.servers) {
            server.close();
        }
        this.frontendRequests.clear();
        this.journal.close();
        fs.rmSync(this.runtime, { recursive: true, force: true });
        return (this.closing = this.backend.dispose());
    }
}
