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

async function waitFor<T>(value: () => T | undefined, what: string, timeout = 10000): Promise<T> {
    const deadline = Date.now() + timeout;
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
    private receivedFrames = 0;
    /** Responses to view/close that are held back, as while R evaluates code. */
    private held?: string[];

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

    holdCloseResponses(): void {
        this.held = [];
    }

    releaseCloseResponses(): void {
        const held = this.held ?? [];
        this.held = undefined;
        for (const response of held) {
            this.socket.write(response);
        }
    }

    closes(view: string, generation: number): number {
        const key = `${view}@${generation}`;
        return this.closed.filter((closed) => closed === key).length;
    }

    private receive(message: Record<string, unknown>): void {
        // The host sends no more frames than the declared limit without acknowledgement.
        this.send('ack', { frames: ++this.receivedFrames });
        if (typeof message.id !== 'string' || typeof message.method !== 'string') {
            return;
        }
        const params = (message.params ?? {}) as Record<string, unknown>;
        if (message.method === 'view/close') {
            this.closed.push(`${String(params.view)}@${String(params.generation)}`);
            const response = JSON.stringify({ id: message.id, result: {} }) + '\n';
            if (this.held) {
                this.held.push(response);
            } else {
                this.socket.write(response);
            }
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

function tabs(): vscode.Tab[] {
    return vscode.window.tabGroups.all.flatMap((group) => group.tabs);
}

function objectViewTabs(): vscode.Tab[] {
    return tabs().filter(
        (tab) =>
            tab.input instanceof vscode.TabInputText && tab.input.uri.scheme === OBJECT_VIEW_SCHEME,
    );
}

function tabUri(tab: vscode.Tab): vscode.Uri {
    return (tab.input as vscode.TabInputText).uri;
}

async function tabText(tab: vscode.Tab): Promise<string> {
    return (await vscode.workspace.openTextDocument(tabUri(tab))).getText();
}

function viewerPanelTabs(label: string): vscode.Tab[] {
    return tabs().filter(
        (tab) => tab.input instanceof vscode.TabInputWebview && tab.label === label,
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
        try {
            await vscode.window.tabGroups.close([...objectViewTabs(), ...viewerPanelTabs('swap')]);
        } finally {
            producer?.dispose();
            producer = undefined;
            disposeJdvHost(HOST_KEY);
            await session.shutdownSessionWatcher();
            sandbox.restore();
        }
    });

    test('keeps each snapshot readable after R releases it', async () => {
        producer = await FakeProducer.connect(await getJdvAddress(HOST_KEY));
        // View() of a changed function with the same title, after the first view was released.
        producer.openObject('v-1', 1, 'f', 'function(x) x + 1');
        await waitFor(() => (producer!.closes('v-1', 1) === 1 ? true : undefined), 'close');
        producer.openObject('v-2', 1, 'f', 'function(x) x + 2');
        await waitFor(() => (producer!.closes('v-2', 1) === 1 ? true : undefined), 'close');
        const opened = await waitFor(() => {
            const found = objectViewTabs();
            return found.length === 2 ? found : undefined;
        }, 'two object view tabs');
        assert.notStrictEqual(tabUri(opened[0]).toString(), tabUri(opened[1]).toString());
        assert.ok(opened.every((tab) => tabUri(tab).path.endsWith('/f.R')));
        const texts = await Promise.all(opened.map(tabText));
        assert.deepStrictEqual([...texts].sort(), ['function(x) x + 1', 'function(x) x + 2']);
        for (const tab of opened) {
            const document = await vscode.workspace.openTextDocument(tabUri(tab));
            assert.strictEqual(document.languageId, 'r');
        }

        // Closing one tab leaves the other one and its text.
        const kept = tabUri(opened[1]).toString();
        const keptText = texts[1];
        assert.strictEqual(await vscode.window.tabGroups.close(opened[0]), true);
        const remaining = await waitFor(() => {
            const found = objectViewTabs();
            return found.length === 1 ? found : undefined;
        }, 'one object view tab');
        assert.strictEqual(tabUri(remaining[0]).toString(), kept);
        assert.strictEqual(await tabText(remaining[0]), keptText);
    });

    test('releases a burst of views and shows R source as R whatever the titles are', async function () {
        this.timeout(60000);
        producer = await FakeProducer.connect(await getJdvAddress(HOST_KEY));
        // More views than the host may have pending requests, while R is too busy to
        // answer. VS Code has a file name pattern for the first title.
        const titles = ['Dockerfile', ...Array.from({ length: 32 }, (_value, i) => `f${i + 2}`)];
        producer.holdCloseResponses();
        titles.forEach((title, index) => {
            producer!.openObject(`v-${index + 1}`, 1, title, `function(x) x + ${index + 1}`);
        });
        const opened = await waitFor(
            () => {
                const found = objectViewTabs();
                return found.length === titles.length ? found : undefined;
            },
            'a tab for every object view',
            30000,
        );
        producer.releaseCloseResponses();
        await waitFor(
            () => (producer!.closed.length >= titles.length ? true : undefined),
            'a close for every object view',
        );
        // Let a repeated close arrive before counting them.
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.deepStrictEqual(
            [...producer.closed].sort(),
            titles.map((_title, index) => `v-${index + 1}@1`).sort(),
        );

        for (const name of ['Dockerfile.R', 'f2.R']) {
            const tab = opened.find((candidate) => tabUri(candidate).path.endsWith(`/${name}`));
            assert.ok(tab, name);
            const document = await waitFor(
                () =>
                    vscode.workspace.textDocuments.find(
                        (candidate) =>
                            candidate.uri.toString() === tabUri(tab).toString() &&
                            candidate.languageId === 'r',
                    ),
                `${name} to be shown as R`,
            );
            assert.strictEqual(
                document.getText(),
                `function(x) x + ${titles.indexOf(name.slice(0, -2)) + 1}`,
            );
        }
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
        await waitFor(
            () => (viewerPanelTabs('swap').length === 1 ? true : undefined),
            'the tree panel',
        );
        producer.openObject('v-swap', 2, 'swap', 'function(x) x + 1');
        const tab = await waitFor(
            () => objectViewTabs().find((candidate) => tabUri(candidate).path.endsWith('/swap.R')),
            'the object view tab',
        );
        assert.strictEqual(await tabText(tab), 'function(x) x + 1');
        await waitFor(
            () => (viewerPanelTabs('swap').length === 0 ? true : undefined),
            'the tree panel to close',
        );
        await waitFor(() => (producer!.closes('v-swap', 2) === 1 ? true : undefined), 'close');
        // Let a stray close of the replaced generation arrive before counting it.
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.strictEqual(producer.closes('v-swap', 1), 0);
        assert.strictEqual(producer.closes('v-swap', 2), 1);
    });
});
