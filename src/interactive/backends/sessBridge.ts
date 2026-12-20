import {
    SESS_PROTOCOL_VERSION,
    acknowledgeSessAttach,
    isSessRequestId,
    rejectSessAttach,
} from '../../sessProtocol';
import * as net from 'net';
import { randomUUID } from 'crypto';
import { localEndpoint, listenLocal } from '../transport';
import { JsonLines } from '../framing';
import { object } from '../protocol';
import { BackendEvent, ClientReply } from '../backend';

interface Pending {
    resolve(value: unknown): void;
    reject(error: Error): void;
    timer: NodeJS.Timeout;
}

/** Pure R sess transport for inspection, editor requests, and adopted events. */
/** R did not answer in time; the request stays queued in R, which may still handle it. */
export class SessRequestTimeoutError extends Error {
    constructor() {
        super('R request timed out');
        this.name = 'SessRequestTimeoutError';
    }
}

export class SessBridge {
    private sess?: net.Socket;
    private sockets = new Set<net.Socket>();
    private servers: net.Server[] = [];
    private pending = new Map<number, Pending>();
    private requests = new Map<
        string,
        { socket: net.Socket; id: unknown; timer: NodeJS.Timeout }
    >();
    private counter = 0;
    private jdvRoute?: { revision: number; address?: string; view_kinds?: readonly string[] };
    private appliedJdvRevision?: number;
    /** A revision that R rejected or did not acknowledge in time. */
    private failedJdvRevision?: number;
    private applyingJdvRoute?: Promise<void>;
    private jdvRouteAttempt?: object;
    private closed = false;
    constructor(
        private directory: string,
        private token: string,
        private emit: (event: BackendEvent) => void,
        private interactiveEvent: (message: Record<string, unknown>) => void,
        private notification: (method: string, params: Record<string, unknown>) => void,
    ) {}

    get endpoint(): string {
        return localEndpoint(this.directory, 'sess.sock');
    }

    async start(): Promise<void> {
        await this.listen('sess.sock', (socket) => this.connectSess(socket));
    }
    private async listen(name: string, connect: (socket: net.Socket) => void): Promise<void> {
        if (this.closed) {
            throw new Error('Bridge disposed during startup');
        }
        const endpoint = localEndpoint(this.directory, name);
        const server = net.createServer((socket) => {
            this.sockets.add(socket);
            const timer = setTimeout(() => {
                if (socket !== this.sess) {
                    socket.destroy();
                }
            }, 5000);
            socket.on('close', () => {
                this.sockets.delete(socket);
                clearTimeout(timer);
            });
            socket.on('error', () => socket.destroy());
            connect(socket);
        });
        this.servers.push(server);
        await listenLocal(server, endpoint);
    }
    private send(socket: net.Socket, message: unknown): void {
        if (!socket.destroyed) {
            socket.write(JSON.stringify(message) + '\n');
        }
    }
    private parse(socket: net.Socket, callback: (message: Record<string, unknown>) => void): void {
        const parser = new JsonLines((message) => {
            if (!this.closed) {
                callback(message);
            }
        });
        socket.on('data', (chunk: Buffer) => {
            try {
                parser.push(chunk);
            } catch {
                socket.destroy();
            }
        });
    }
    private connectSess(socket: net.Socket): void {
        let sessionId: string | undefined;
        this.parse(socket, (message) => {
            if (message.method === 'attach') {
                if (!socket.writable) {
                    return;
                }
                const id = message.id;
                const reject = (reason: string) =>
                    socket.end(rejectSessAttach(id, reason), () => socket.destroy());
                if (message.jsonrpc !== '2.0' || !isSessRequestId(id)) {
                    reject('Expected a JSON-RPC 2.0 attach request with an id.');
                    return;
                }
                if (
                    !message.params ||
                    typeof message.params !== 'object' ||
                    Array.isArray(message.params)
                ) {
                    reject('Expected an attach metadata object.');
                    return;
                }
                const params = object(message.params);
                if (params.protocol_version !== SESS_PROTOCOL_VERSION) {
                    reject(`Unsupported sess protocol version; expected ${SESS_PROTOCOL_VERSION}.`);
                    return;
                }
                if (params.interactive_token !== this.token) {
                    reject('Invalid Interactive session token.');
                    return;
                }
                const requestedSession =
                    typeof params.session_id === 'string' ? params.session_id.trim() : '';
                if (!requestedSession) {
                    reject('Missing or invalid session_id.');
                    return;
                }
                if (sessionId && sessionId !== requestedSession) {
                    reject('This connection is already attached to another session.');
                    return;
                }
                if (this.sess && this.sess !== socket) {
                    socket.destroy();
                    return;
                }
                socket.write(acknowledgeSessAttach(id));
                this.sess = socket;
                this.appliedJdvRevision = undefined;
                this.failedJdvRevision = undefined;
                this.pushJdvRoute();
                if (sessionId) {
                    return;
                }
                sessionId = requestedSession;
                this.emit({
                    type: 'metadata',
                    metadata: {
                        rPid: Number(params.pid),
                        rVersion: String(params.version),
                        runtimeSessionId: sessionId,
                    },
                });
                return;
            }
            if (!sessionId || this.sess !== socket || !socket.writable) {
                return;
            }
            if (typeof message.id === 'number' && !message.method) {
                const pending = this.pending.get(message.id);
                if (!pending) {
                    return;
                }
                clearTimeout(pending.timer);
                this.pending.delete(message.id);
                if (message.error) {
                    pending.reject(new Error(JSON.stringify(message.error)));
                } else {
                    pending.resolve(message.result);
                }
            } else if (message.method === 'interactive_event' && message.id === undefined) {
                this.interactiveEvent(object(message.params));
            } else if (
                typeof message.method === 'string' &&
                message.method &&
                message.id !== undefined
            ) {
                const id = randomUUID();
                const timer = setTimeout(() => {
                    this.requests.delete(id);
                    this.emit({ type: 'clientRequestExpired', id });
                    this.send(socket, {
                        jsonrpc: '2.0',
                        id: message.id,
                        error: {
                            code: -32000,
                            message: 'No controlling editor replied within 30 seconds',
                        },
                    });
                }, 30000);
                this.requests.set(id, { socket, id: message.id, timer });
                this.emit({
                    type: 'clientRequest',
                    id,
                    method: message.method,
                    params: message.params,
                });
            } else if (typeof message.method === 'string' && message.method) {
                this.notification(message.method, object(message.params ?? {}));
            }
        });
        socket.on('close', () => {
            if (this.sess !== socket) {
                return;
            }
            this.sess = undefined;
            this.appliedJdvRevision = undefined;
            this.applyingJdvRoute = undefined;
            this.jdvRouteAttempt = undefined;
            this.rejectPending();
            for (const [id, request] of this.requests) {
                clearTimeout(request.timer);
                this.requests.delete(id);
                if (!this.closed) {
                    this.emit({ type: 'clientRequestExpired', id });
                }
            }
            if (!this.closed) {
                this.emit({ type: 'unavailable', message: 'R inspection transport disconnected' });
            }
        });
    }
    setJdvRoute(revision: number, address?: string, viewKinds?: readonly string[]): void {
        // The view kinds belong to this listener, so they are sent only with its address.
        this.jdvRoute = {
            revision,
            address,
            view_kinds: address === undefined ? undefined : viewKinds,
        };
        this.pushJdvRoute();
    }

    private pushJdvRoute(): void {
        const route = this.jdvRoute;
        const socket = this.sess;
        if (!socket || !route) {
            return;
        }
        this.failedJdvRevision = undefined;
        const attempt = {};
        this.jdvRouteAttempt = attempt;
        const applying = this.request('jdv_route', route)
            .then((applied) => {
                if (applied !== true) {
                    throw new Error('R did not acknowledge the jdv route');
                }
                if (this.jdvRouteAttempt === attempt) {
                    this.appliedJdvRevision = route.revision;
                }
            })
            .catch((error: unknown) => {
                if (this.sess !== socket || socket.destroyed) {
                    throw error;
                }
                // R is still connected but rejected the route or did not
                // answer in time. Code still runs: R checks the revision it is
                // given before opening a viewer, so it cannot use an older route.
                if (this.jdvRouteAttempt === attempt) {
                    this.failedJdvRevision = route.revision;
                }
            })
            .finally(() => {
                if (this.jdvRouteAttempt === attempt) {
                    this.jdvRouteAttempt = undefined;
                    this.applyingJdvRoute = undefined;
                }
            });
        this.applyingJdvRoute = applying;
        void applying.catch(() => undefined);
    }

    /** The current jdv route, which a Workspace open asks R to match before it shows a viewer. */
    workspaceJdvRoute(): { revision: number; address?: string } | undefined {
        return this.jdvRoute;
    }

    /** The route revision that dispatched code must have R apply before it opens a viewer. */
    jdvRouteRevision(): number | undefined {
        return this.jdvRoute?.revision;
    }

    /** Whether R has acknowledged the current route, so a viewer opens at it. */
    jdvRouteApplied(): boolean {
        return !this.jdvRoute || this.appliedJdvRevision === this.jdvRoute.revision;
    }

    /**
     * Resolves once R has applied the current route or failed to; rejects only
     * when R is disconnected. A failed route is tried again by the next caller
     * that passes `retry`, such as the next dispatch.
     */
    pendingJdvRoute(signal?: AbortSignal, retry = false): Promise<void> | undefined {
        if (this.jdvRouteApplied()) {
            return;
        }
        if (this.failedJdvRevision === this.jdvRoute!.revision && !retry) {
            return;
        }
        if (signal?.aborted) {
            return Promise.reject(new Error('Dispatch cancelled'));
        }
        if (!this.applyingJdvRoute) {
            this.pushJdvRoute();
        }
        const applying = this.applyingJdvRoute;
        if (!applying) {
            return Promise.reject(new Error('R session is disconnected'));
        }
        if (!signal) {
            return applying;
        }
        return new Promise<void>((resolve, reject) => {
            const abort = () => reject(new Error('Dispatch cancelled'));
            signal.addEventListener('abort', abort, { once: true });
            void applying.then(resolve, reject).finally(() => {
                signal.removeEventListener('abort', abort);
            });
        });
    }

    request(method: string, params: Record<string, unknown>, timeout = 10000): Promise<unknown> {
        const socket = this.sess;
        if (this.closed || !socket || socket.destroyed) {
            return Promise.reject(new Error('R session is disconnected'));
        }
        return new Promise((resolve, reject) => {
            const id = ++this.counter;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new SessRequestTimeoutError());
            }, timeout);
            this.pending.set(id, { resolve, reject, timer });
            this.send(socket, { jsonrpc: '2.0', id, method, params });
        });
    }
    reply(id: string, reply: ClientReply): void {
        const request = this.requests.get(id);
        if (!request) {
            return;
        }
        clearTimeout(request.timer);
        this.requests.delete(id);
        this.send(request.socket, {
            jsonrpc: '2.0',
            id: request.id,
            ...(reply.error
                ? { error: { code: -32000, message: reply.error } }
                : { result: reply.result ?? null }),
        });
    }
    private rejectPending(): void {
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('R disconnected'));
        }
        this.pending.clear();
    }
    dispose(): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.rejectPending();
        for (const request of this.requests.values()) {
            clearTimeout(request.timer);
        }
        this.requests.clear();
        for (const socket of this.sockets) {
            socket.destroy();
        }
        for (const server of this.servers) {
            server.close();
        }
    }
}
