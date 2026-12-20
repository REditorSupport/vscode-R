import * as assert from 'assert';
import * as net from 'net';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import * as session from '../../session';
import { disposeJdvHost, getJdvAddress } from '../../jdvViewer';
import { OBJECT_VIEW_SCHEME } from '../../jdvObjectView';
import { mockExtensionContext } from '../common/mockvscode';

const HOST_KEY = 'jdv-object-view-test';

async function waitFor<T>(value: () => T | undefined, what: string): Promise<T> {
    const deadline = Date.now() + 10000;
    for (;;) {
        const current = value();
        if (current !== undefined) {
            return current;
        }
        if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for ${what}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

/**
 * A jdv producer that sends what a test gives it and records the views that the
 * host closes. It answers every other request as unsupported.
 */
class FakeProducer {
    readonly closed: string[] = [];
    private buffer = '';

    private constructor(private readonly socket: net.Socket) {
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
            this.buffer += chunk;
            let end: number;
            while ((end = this.buffer.indexOf('\n')) >= 0) {
                const line = this.buffer.slice(0, end);
                this.buffer = this.buffer.slice(end + 1);
                if (line) {
                    this.receive(JSON.parse(line) as Record<string, unknown>);
                }
            }
        });
    }

    static async connect(address: string): Promise<FakeProducer> {
        const socketPath = address.startsWith('npipe:')
            ? `\\\\.\\pipe\\${path.basename(address)}`
            : address;
        const socket = net.connect(socketPath);
        await new Promise<void>((resolve, reject) => {
            socket.once('connect', resolve);
            socket.once('error', reject);
        });
        const producer = new FakeProducer(socket);
        producer.send('hello', {
            protocol: 1,
            session: 'object-view-test',
            producer: { name: 'test', version: '1' },
            view_kinds: ['grid', 'tree', 'object'],
            limits: {
                max_unacked_frames: 32,
                max_unacked_bytes: 10485760,
                queue_messages: 32,
                queue_bytes: 10485760,
                max_request_bytes: 10485760,
                max_message_bytes: 10485760,
            },
        });
        return producer;
    }

    send(method: string, params: Record<string, unknown>): void {
        this.socket.write(JSON.stringify({ method, params }) + '\n');
    }

    openObject(view: string, generation: number, title: string, source: string): void {
        this.send('view/open', {
            view,
            generation,
            title,
            reason: 'register',
            kind: 'object',
            access: 'snapshot',
            encoding: 'jdv-json',
            representations: [
                {
                    type: 'jdv.source',
                    media_type: 'text/plain',
                    data: source,
                    metadata: { language: 'r' },
                },
            ],
        });
    }

    closes(view: string, generation: number): number {
        const key = `${view}@${generation}`;
        return this.closed.filter((closed) => closed === key).length;
    }

    private receive(message: Record<string, unknown>): void {
        if (typeof message.id !== 'string' || typeof message.method !== 'string') {
            return;
        }
        const params = (message.params ?? {}) as Record<string, unknown>;
        if (message.method === 'view/close') {
            this.closed.push(`${String(params.view)}@${String(params.generation)}`);
            this.socket.write(JSON.stringify({ id: message.id, result: {} }) + '\n');
        } else {
            this.socket.write(
                JSON.stringify({
                    id: message.id,
                    error: { code: 'unsupported', message: 'Not served by the test producer' },
                }) + '\n',
            );
        }
    }

    dispose(): void {
        this.socket.destroy();
    }
}

function objectViewDocuments(): vscode.TextDocument[] {
    return vscode.workspace.textDocuments.filter(
        (document) => document.uri.scheme === OBJECT_VIEW_SCHEME,
    );
}

function tabs(): vscode.Tab[] {
    return vscode.window.tabGroups.all.flatMap((group) => group.tabs);
}

function objectViewTabs(): vscode.Tab[] {
    return tabs().filter(
        (tab) =>
            tab.input instanceof vscode.TabInputText && tab.input.uri.scheme === OBJECT_VIEW_SCHEME,
    );
}

suite('jdv object views', () => {
    let sandbox: sinon.SinonSandbox;
    let producer: FakeProducer | undefined;

    setup(() => {
        sandbox = sinon.createSandbox();
        const root = path.join(__dirname, '..', '..', '..');
        mockExtensionContext(root, sandbox);
        // Sets the resource directory that the List Viewer page loads.
        session.deploySessionWatcher(root);
    });

    teardown(async () => {
        await vscode.window.tabGroups.close(objectViewTabs());
        producer?.dispose();
        producer = undefined;
        disposeJdvHost(HOST_KEY);
        await session.shutdownSessionWatcher();
        sandbox.restore();
    });

    test('keeps each snapshot readable after R releases it', async () => {
        producer = await FakeProducer.connect(await getJdvAddress(HOST_KEY));
        // View() of a changed function with the same title, after the first view was released.
        producer.openObject('v-1', 1, 'f', 'function(x) x + 1');
        await waitFor(() => (producer!.closes('v-1', 1) === 1 ? true : undefined), 'close');
        producer.openObject('v-2', 1, 'f', 'function(x) x + 2');
        await waitFor(() => (producer!.closes('v-2', 1) === 1 ? true : undefined), 'close');
        const documents = await waitFor(() => {
            const found = objectViewDocuments();
            return found.length === 2 ? found : undefined;
        }, 'two object view documents');
        assert.notStrictEqual(documents[0].uri.toString(), documents[1].uri.toString());
        assert.deepStrictEqual(documents.map((document) => document.languageId).sort(), ['r', 'r']);
        assert.deepStrictEqual(documents.map((document) => document.getText()).sort(), [
            'function(x) x + 1',
            'function(x) x + 2',
        ]);

        // Closing one tab leaves the other document readable.
        const first = objectViewTabs().find(
            (tab) =>
                (tab.input as vscode.TabInputText).uri.toString() === documents[0].uri.toString(),
        );
        assert.ok(first);
        await vscode.window.tabGroups.close(first);
        const remaining = await vscode.workspace.openTextDocument(documents[1].uri);
        assert.strictEqual(remaining.getText(), documents[1].getText());
    });

    test('replaces a tree panel of the same view with an object view', async () => {
        producer = await FakeProducer.connect(await getJdvAddress(HOST_KEY));
        // View(list(a = 1), title = "swap") and then View(function(x) x + 1, title = "swap").
        producer.send('view/open', {
            view: 'v-swap',
            generation: 1,
            title: 'swap',
            reason: 'register',
            kind: 'tree',
            access: 'random',
            encoding: 'jdv-json',
            capabilities: { children: true },
            class: ['list'],
            type: 'list',
        });
        const panelTab = () =>
            tabs().find(
                (tab) => tab.input instanceof vscode.TabInputWebview && tab.label === 'swap',
            );
        await waitFor(panelTab, 'the tree panel');
        producer.openObject('v-swap', 2, 'swap', 'function(x) x + 1');
        const document = await waitFor(
            () => objectViewDocuments().find((candidate) => candidate.uri.path.endsWith('/swap.R')),
            'the object view document',
        );
        assert.strictEqual(document.getText(), 'function(x) x + 1');
        await waitFor(() => (panelTab() ? undefined : true), 'the tree panel to close');
        await waitFor(() => (producer!.closes('v-swap', 2) === 1 ? true : undefined), 'close');
        // Let a stray close of the replaced generation arrive before counting it.
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.strictEqual(producer.closes('v-swap', 1), 0);
        assert.strictEqual(producer.closes('v-swap', 2), 1);
    });
});
