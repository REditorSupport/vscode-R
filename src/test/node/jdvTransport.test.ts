import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Server, Socket } from 'node:net';
import fs = require('node:fs');
import * as sinon from 'sinon';
import { JdvHost, JdvPeer } from '../../jdvTransport';
import { JsonObject } from '../../jdvAdapter';

class FakeSocket extends EventEmitter {
    destroyed = false;
    readonly written: JsonObject[] = [];
    write(bytes: Buffer): boolean {
        this.written.push(JSON.parse(bytes.toString('utf8')) as JsonObject);
        return true;
    }
    destroy(): void {
        this.destroyed = true;
    }
    setNoDelay(): this {
        return this;
    }
}

function connection(limits: JsonObject = {}) {
    const socket = new FakeSocket();
    const reasons: string[] = [];
    const notifications: JsonObject[] = [];
    const peer = new JdvPeer(socket as unknown as Socket, {
        notification: (_peer, _method, params) => notifications.push(params),
        closed: (_peer, reason) => reasons.push(reason),
    });
    socket.emit(
        'data',
        Buffer.from(
            JSON.stringify({
                method: 'hello',
                params: {
                    protocol: 1,
                    session: 'test',
                    producer: { name: 'test', version: '1' },
                    limits: {
                        max_unacked_frames: 32,
                        max_unacked_bytes: 10485760,
                        queue_messages: 32,
                        queue_bytes: 10485760,
                        max_request_bytes: 10485760,
                        max_message_bytes: 10485760,
                        ...limits,
                    },
                },
            }) + '\n',
        ),
    );
    return { socket, peer, reasons, notifications };
}

suite('jdv transport framing', () => {
    test('receives a large UTF-8 JSON line in tiny chunks', async () => {
        const { socket, peer } = connection();
        try {
            const response = peer.request('grid/rows', {});
            const value = 'λ🙂'.repeat(350000);
            const frame = Buffer.from(
                JSON.stringify({ id: 'vscode-r-1', result: { value } }) + '\n',
            );
            for (let offset = 0; offset < frame.length; offset += 17) {
                socket.emit('data', frame.subarray(offset, offset + 17));
            }
            assert.deepEqual(await response, { value });
            assert.equal(peer.isClosed, false);
        } finally {
            peer.close('test complete');
        }
    });

    test('dispatches several messages and retains a partial next line', () => {
        const { socket, peer, notifications } = connection();
        try {
            const line = (value: number) =>
                JSON.stringify({ method: 'view/open', params: { value } }) + '\n';
            const third = line(3);
            socket.emit('data', Buffer.from(line(1) + line(2) + third.slice(0, 10)));
            assert.deepEqual(notifications, [{ value: 1 }, { value: 2 }]);
            socket.emit('data', Buffer.from(third.slice(10)));
            assert.deepEqual(notifications, [{ value: 1 }, { value: 2 }, { value: 3 }]);
        } finally {
            peer.close('test complete');
        }
    });

    test('receives Arrow headers and bodies across every split and in one-byte chunks', async () => {
        const body = Buffer.from([0, 10, 255, 13, 123, 34, 0, 10]);
        const result = {
            view: 'v',
            generation: 1,
            transfer: { encoding: 'arrow-ipc', byte_length: body.length },
        };
        const header = Buffer.from(JSON.stringify({ id: 'vscode-r-1', result }) + '\n');
        const following = Buffer.from(JSON.stringify({ id: 'vscode-r-2', result: 'next' }) + '\n');
        const frame = Buffer.concat([header, body, following]);
        const deliveries: Buffer[][] = [];
        for (let split = 1; split < frame.length; split++) {
            deliveries.push([frame.subarray(0, split), frame.subarray(split)]);
        }
        deliveries.push(Array.from(frame, (_value, index) => frame.subarray(index, index + 1)));
        for (const chunks of deliveries) {
            const { socket, peer } = connection();
            try {
                const response = peer.requestWithBody('stream/next', { view: 'v', generation: 1 });
                const next = peer.request('grid/rows', {});
                for (const chunk of chunks) {
                    socket.emit('data', chunk);
                }
                assert.deepEqual(await response, { result, body: new Uint8Array(body) });
                assert.equal(await next, 'next');
                assert.equal(peer.isClosed, false);
            } finally {
                peer.close('test complete');
            }
        }
    });

    test('closes on an oversized unterminated line or a complete oversized line', () => {
        for (const newline of ['', '\n']) {
            const { socket, peer, reasons } = connection();
            const line = Buffer.from(
                JSON.stringify({ result: 'x'.repeat(10 * 1024 * 1024) }) + newline,
            );
            for (let offset = 0; offset < line.length; offset += 16384) {
                socket.emit('data', line.subarray(offset, offset + 16384));
            }
            assert.equal(peer.isClosed, true);
            assert.equal(socket.destroyed, true);
            assert.match(reasons[0], /exceeds the size limit/);
        }
    });

    test('closes on invalid binary frame lengths and missing response ids', () => {
        for (const [id, length] of [
            ['x', -1],
            ['x', 1.5],
            ['x', 10 * 1024 * 1024],
            [null, 1],
        ]) {
            const { socket, peer, reasons } = connection();
            socket.emit(
                'data',
                Buffer.from(
                    JSON.stringify({
                        id,
                        result: { transfer: { encoding: 'arrow-ipc', byte_length: length } },
                    }) + '\n',
                ),
            );
            assert.equal(peer.isClosed, true);
            assert.equal(socket.destroyed, true);
            assert.match(reasons[0], /Invalid jdv binary frame/);
        }
    });
});

suite('jdv view closes', () => {
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    /** Acknowledges every frame written so far, then sends a message if given. */
    function reply(socket: FakeSocket, message?: JsonObject): void {
        const ack = { method: 'ack', params: { frames: socket.written.length } };
        const lines = message ? [ack, message] : [ack];
        socket.emit('data', Buffer.from(lines.map((line) => JSON.stringify(line) + '\n').join('')));
    }

    function closesOf(socket: FakeSocket): JsonObject[] {
        return socket.written.filter((frame) => frame.method === 'view/close');
    }

    test('sends a close once a pending request of another kind settles', async () => {
        const { socket, peer } = connection();
        try {
            const requests = Array.from({ length: 32 }, (_value, index) =>
                peer.request('grid/rows', { index }),
            );
            const others = Promise.allSettled(requests.slice(1));
            const failed = assert.rejects(requests[0], /no rows/);
            peer.closeView('v-1', 3);
            reply(socket);
            assert.deepEqual(closesOf(socket), []);
            reply(socket, {
                id: socket.written[0].id,
                error: { code: 'unsupported', message: 'no rows' },
            });
            await failed;
            reply(socket);
            assert.deepEqual(
                closesOf(socket).map((frame) => frame.params),
                [{ view: 'v-1', generation: 3 }],
            );
            peer.close('test complete');
            await others;
        } finally {
            peer.close('test complete');
        }
    });

    test('sends every close once and leaves room for other requests', async () => {
        const { socket, peer } = connection();
        try {
            const views = Array.from({ length: 40 }, (_value, index) => ({
                view: `v-${index + 1}`,
                generation: index + 1,
            }));
            for (const { view, generation } of views) {
                peer.closeView(view, generation);
            }
            const rows = peer.request('grid/rows', {});
            const request = socket.written.find((frame) => frame.method === 'grid/rows');
            assert.ok(request, 'the request is sent while closes are pending');
            reply(socket, { id: request.id, result: 'rows' });
            assert.equal(await rows, 'rows');

            // R answers one close at a time. A failed close is not sent again.
            for (let answered = 0; answered < closesOf(socket).length; answered++) {
                const { id } = closesOf(socket)[answered];
                reply(
                    socket,
                    answered % 2
                        ? { id, result: {} }
                        : { id, error: { code: 'view_not_found', message: 'gone' } },
                );
                await settle();
            }
            assert.deepEqual(
                closesOf(socket).map((frame) => frame.params),
                views,
            );
        } finally {
            peer.close('test complete');
        }
    });

    test('does not send more closes than the request queue of R holds', async () => {
        const { socket, peer } = connection({ queue_messages: 2 });
        try {
            for (let index = 1; index <= 5; index++) {
                peer.closeView(`v-${index}`, 1);
            }
            // An acknowledged frame can still wait in the queue of R.
            reply(socket);
            await settle();
            assert.equal(closesOf(socket).length, 2);
            for (let answered = 0; answered < 5; answered++) {
                reply(socket, { id: closesOf(socket)[answered].id, result: {} });
                await settle();
                assert.equal(closesOf(socket).length, Math.min(answered + 3, 5));
            }
        } finally {
            peer.close('test complete');
        }
    });
});

suite('jdv listener setup', () => {
    test('closes the listener and removes its socket when setting permissions fails', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const sandbox = sinon.createSandbox();
        try {
            const chmod = sandbox
                .stub(fs, 'chmodSync')
                .throws(new Error('permission setup failed'));
            const close = sandbox.spy(Server.prototype, 'close');
            const ignore = () => undefined;
            await assert.rejects(
                JdvHost.create({
                    viewOpen: ignore,
                    viewClosed: ignore,
                    viewUpdateFailed: ignore,
                    viewTracking: ignore,
                    disconnected: ignore,
                }),
                /permission setup failed/,
            );
            sinon.assert.calledOnce(close);
            assert.equal(fs.existsSync(chmod.firstCall.args[0]), false);
        } finally {
            sandbox.restore();
        }
    });
});
