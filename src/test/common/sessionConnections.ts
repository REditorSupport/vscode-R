import * as assert from 'assert';
import * as net from 'net';
import * as os from 'os';
import * as session from '../../session';
import { SESS_PROTOCOL_VERSION, type SessAttachJdv } from '../../sessProtocol';

export function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

export async function waitForValue<T>(condition: () => T | undefined, timeout = 10000): Promise<T> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const value = condition();
        if (value !== undefined) {
            return value;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for a session transition');
}

export interface SessionAttachMetadata {
    attachmentId?: string | null;
    autoActivate?: boolean;
    plotUrl?: string;
}

export function sessAttachRequest(params: Record<string, unknown>): string {
    return (
        JSON.stringify({
            jsonrpc: '2.0',
            id: 'attach-test',
            method: 'attach',
            params: { protocol_version: SESS_PROTOCOL_VERSION, ...params },
        }) + '\n'
    );
}

function observeAttachReply(
    socket: net.Socket,
    id: string,
    onMessage?: (message: Record<string, unknown>) => void,
): Promise<Record<string, unknown>> {
    const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
        let buffer = '';
        const cleanup = () => {
            socket.off('data', onData);
            socket.off('close', onClose);
        };
        const onClose = () => {
            cleanup();
            reject(new Error('Socket closed before acknowledging attach'));
        };
        const onData = (data: Buffer) => {
            buffer += data.toString();
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) {
                if (!line) {
                    continue;
                }
                const message = JSON.parse(line) as Record<string, unknown>;
                onMessage?.(message);
                if (message.id === id && !message.method) {
                    if (!onMessage) {
                        cleanup();
                    }
                    resolve(message);
                    if (!onMessage) {
                        return;
                    }
                }
            }
        };
        socket.on('data', onData);
        socket.once('close', onClose);
    });
    void reply.catch(() => undefined);
    return reply;
}

function attachJdv(reply: Record<string, unknown> | undefined): NonNullable<SessAttachJdv> {
    assert.strictEqual(reply?.jsonrpc, '2.0');
    const result = reply?.result as
        | { jdv?: SessAttachJdv; tools?: { consent_directory?: unknown } }
        | undefined;
    assert.ok(result?.jdv, 'The native attach response should describe the jdv listener');
    // A terminal that reattaches after a window reload takes the new host's consent directory.
    const directory = result.tools?.consent_directory;
    assert.ok(
        directory === null || (typeof directory === 'string' && directory.length > 0),
        'The native attach response should name the tool consent directory',
    );
    return result.jdv;
}

export async function attachSessionSocket(
    socket: net.Socket,
    params: Record<string, unknown>,
    expectedError?: RegExp,
): Promise<void> {
    const reply = observeAttachReply(socket, 'attach-test');
    socket.write(sessAttachRequest(params));
    const message = await reply;
    if (expectedError) {
        const error = message.error as { code: number; message: string };
        assert.strictEqual(error.code, -32602);
        assert.match(error.message, expectedError);
    } else {
        assert.ok('address' in attachJdv(message));
    }
}

/** Real IPC handshakes shared by terminal routing and startup regressions. */
export class SessionConnections {
    private readonly clients: net.Socket[] = [];
    private readonly sockets: session.Session['socket'][] = [];
    private readonly ids = new Set<string>();
    private readonly clientsById = new Map<string, net.Socket>();
    private readonly messagesById = new Map<string, string>();
    private readonly attachReplies = new Map<
        session.Session['socket'],
        Promise<Record<string, unknown>>
    >();
    private requestSequence = 0;

    async attach(
        id: string,
        pid: number,
        host = os.hostname(),
        metadata?: SessionAttachMetadata,
    ): Promise<session.Session['socket']> {
        const socket = await this.startAttach(id, pid, host, metadata);
        assert.ok('address' in (await this.waitForAttach(socket)));
        // Also wait for terminal association and the activation decision.
        await socket._terminalLookup;
        assert.strictEqual(socket.destroyed, false);
        return socket;
    }

    /** Start a handshake without waiting for registration or terminal discovery. */
    async startAttach(
        id: string,
        pid: number,
        host = os.hostname(),
        metadata?: SessionAttachMetadata,
        onMessage?: (message: Record<string, unknown>) => void,
    ): Promise<session.Session['socket']> {
        const endpoint = await session.getGlobalPipePath();
        const previous = new Set(session.activeConnections);
        const client = net.createConnection(endpoint);
        this.clients.push(client);
        await new Promise<void>((resolve, reject) => {
            client.once('connect', resolve);
            client.once('error', reject);
        });
        const socket = await waitForValue(() =>
            [...session.activeConnections].find((candidate) => !previous.has(candidate)),
        );
        this.sockets.push(socket);
        this.ids.add(id);
        const payload = sessAttachRequest({
            session_id: id,
            host,
            pid,
            version: '4.4.0',
            tempdir: '/tmp',
            wd: '/tmp',
            ...(metadata?.attachmentId !== undefined
                ? { attachment_id: metadata.attachmentId }
                : {}),
            ...(metadata?.autoActivate !== undefined
                ? { auto_activate: metadata.autoActivate }
                : {}),
            ...(metadata?.plotUrl !== undefined ? { plot_url: metadata.plotUrl } : {}),
        });
        this.attachReplies.set(socket, observeAttachReply(client, 'attach-test', onMessage));
        this.clientsById.set(id, client);
        this.messagesById.set(id, payload);
        client.write(payload);
        return socket;
    }

    async waitForAttach(socket: session.Session['socket']): Promise<NonNullable<SessAttachJdv>> {
        return attachJdv(await this.attachReplies.get(socket));
    }

    repeatAttach(id: string): void {
        const client = this.clientsById.get(id);
        const payload = this.messagesById.get(id);
        if (!client || !payload) {
            throw new Error(`No attach handshake is recorded for ${id}`);
        }
        client.write(payload);
    }

    async request(id: string, method: string): Promise<Record<string, unknown>> {
        const client = this.clientsById.get(id);
        if (!client) {
            throw new Error(`No client is recorded for ${id}`);
        }
        const requestId = `session-test-${++this.requestSequence}`;
        let buffer = '';
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(
                () => finish(new Error(`Timed out waiting for ${method}`)),
                5000,
            );
            const onData = (data: Buffer) => {
                buffer += data.toString('utf8');
                const lines = buffer.split('\n');
                buffer = lines.pop() ?? '';
                for (const line of lines) {
                    if (!line) {
                        continue;
                    }
                    let response: Record<string, unknown>;
                    try {
                        response = JSON.parse(line) as Record<string, unknown>;
                    } catch {
                        continue;
                    }
                    if (response.id === requestId) {
                        finish(undefined, response);
                        return;
                    }
                }
            };
            const onError = (error: Error) => finish(error);
            const finish = (error?: Error, response?: Record<string, unknown>) => {
                clearTimeout(timeout);
                client.off('data', onData);
                client.off('error', onError);
                if (error) {
                    reject(error);
                } else {
                    resolve(response!);
                }
            };
            client.on('data', onData);
            client.once('error', onError);
            client.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params: {} })}\n`,
            );
        });
    }

    async dispose(): Promise<void> {
        for (const id of this.ids) {
            await session.cleanupSession(id);
        }
        this.clients.forEach((client) => client.destroy());
        this.sockets.forEach((socket) => socket.destroy());
    }
}
