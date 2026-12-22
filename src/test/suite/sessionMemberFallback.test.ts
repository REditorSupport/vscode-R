import * as assert from 'node:assert';
import { Socket } from 'node:net';
import * as vscode from 'vscode';
import { registerSessionCompletionProviders } from '../../completions';
import * as session from '../../session';

suite('Session member completion fallback', () => {
    test('defers to independent R providers and only inspects an unanswered R request', async () => {
        const content = 'sessionProbe$';
        const r = await vscode.workspace.openTextDocument({ language: 'r', content });
        const other = await vscode.workspace.openTextDocument({ language: 'plaintext', content });
        const owner = new session.Session('member-fallback', 'host', '', '', new Socket());
        owner.workspaceData.globalenv.sessionProbe = { class: 'list', type: 'list', str: 'list' };
        const requests: Record<string, unknown>[] = [];
        owner.requester = (request) => {
            requests.push(request);
            return Promise.resolve([
                { name: 'probeMethod', type: 'unknown', str: '' },
                { name: 'probeLive', type: 'integer', str: 'int' },
            ]);
        };

        const method = new vscode.CompletionItem('probeMethod', vscode.CompletionItemKind.Method);
        method.insertText = new vscode.SnippetString('probeMethod($0)');
        const field = new vscode.CompletionItem('probeStatic', vscode.CompletionItemKind.Field);
        let answer = new vscode.CompletionList([method]);
        let calls = 0;
        const complete = async (document: vscode.TextDocument, manual = false) => {
            const result = await vscode.commands.executeCommand<vscode.CompletionList>(
                'vscode.executeCompletionItemProvider',
                document.uri,
                document.positionAt(content.length),
                manual ? undefined : '$',
            );
            const labels = result.items
                .map((item) => (typeof item.label === 'string' ? item.label : item.label.label))
                .filter((label) => ['probeMethod', 'probeLive', 'probeStatic'].includes(label))
                .sort();
            return { labels, items: result.items };
        };

        const fallback = registerSessionCompletionProviders();
        const independent = vscode.languages.registerCompletionItemProvider(
            { language: 'r', scheme: 'untitled' },
            {
                provideCompletionItems() {
                    calls++;
                    return answer;
                },
            },
            '$',
        );
        try {
            session.bindSessionDocument(r.uri, owner);
            session.bindSessionDocument(other.uri, owner);

            const shared = await complete(r);
            assert.deepStrictEqual(shared.labels, ['probeMethod']);
            const item = shared.items.find((candidate) => candidate.label === 'probeMethod');
            assert.strictEqual(item?.kind, vscode.CompletionItemKind.Method);
            assert.ok(item.insertText instanceof vscode.SnippetString);
            assert.strictEqual(item.insertText.value, 'probeMethod($0)');
            assert.strictEqual(requests.length, 0);

            // Even an incomplete list with no overlapping names takes priority.
            answer = new vscode.CompletionList([field], true);
            assert.deepStrictEqual((await complete(r)).labels, ['probeStatic']);
            assert.strictEqual(requests.length, 0);

            answer = new vscode.CompletionList([]);
            const live = ['probeLive', 'probeMethod'];
            const lookup = { method: 'completion', params: { expr: 'sessionProbe', trigger: '$' } };
            assert.deepStrictEqual((await complete(r)).labels, live);
            assert.strictEqual(calls, 3);
            assert.deepStrictEqual(requests, [lookup]);

            independent.dispose();
            assert.deepStrictEqual((await complete(r)).labels, live);
            assert.strictEqual(calls, 3);
            assert.deepStrictEqual(requests, [lookup, lookup]);

            assert.deepStrictEqual((await complete(r, true)).labels, live);
            assert.deepStrictEqual((await complete(other)).labels, []);
            assert.strictEqual(requests.length, 3);
        } finally {
            independent.dispose();
            fallback.dispose();
            session.unbindSessionDocument(other.uri);
            session.unbindSessionDocument(r.uri);
            owner.socket.destroy();
        }
    });
});
