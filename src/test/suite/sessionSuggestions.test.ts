import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import * as session from '../../session';
import { LiveCompletionItemProvider } from '../../completions';

suite('Session suggestions at the cursor', () => {
    let sandbox: sinon.SinonSandbox;
    let owner: session.Session;
    let cancellation: vscode.CancellationTokenSource;
    const provider = new LiveCompletionItemProvider();
    const elements = [
        { name: 'draw', type: 'closure', str: 'function' },
        { name: 'a b', type: 'double', str: 'numeric' },
        { name: 'if', type: 'unknown', str: '' },
        { name: 'a`b', type: 'NULL', str: 'NULL' },
    ];
    setup(() => {
        sandbox = sinon.createSandbox();
        cancellation = new vscode.CancellationTokenSource();
        const value = { type: 'list', class: 'list', str: 'list', names: ['a b', 'a"b'] };
        owner = {
            workspaceData: {
                globalenv: { obj: value, unrelated: value, 'my value': value },
                revision: 1,
            },
            requester: () => Promise.resolve(elements),
        } as unknown as session.Session;
        sandbox.stub(session, 'sessionForDocument').callsFake(() => owner);
    });

    teardown(() => {
        cancellation.dispose();
        sandbox.restore();
    });

    async function complete(code: string, triggerCharacter?: string) {
        const offset = code.indexOf('|');
        const doc = await vscode.workspace.openTextDocument({
            language: 'r',
            content: code.replace('|', ''),
        });
        return provider.provideCompletionItems(doc, doc.positionAt(offset), cancellation.token, {
            triggerKind: triggerCharacter
                ? vscode.CompletionTriggerKind.TriggerCharacter
                : vscode.CompletionTriggerKind.Invoke,
            triggerCharacter,
        });
    }

    test('classifies functions with the editor enum and quotes R names', async () => {
        const items = await complete('obj$|', '$');
        assert.strictEqual(items[0].kind, vscode.CompletionItemKind.Method);
        assert.strictEqual(items[1].kind, vscode.CompletionItemKind.Field);
        assert.strictEqual(items[1].insertText, '`a b`');
        assert.strictEqual(items[2].insertText, '`if`');
        assert.strictEqual(items[2].documentation, undefined);
        assert.strictEqual(items[3].insertText, '`a\\`b`');
        assert.strictEqual(items[2].kind, vscode.CompletionItemKind.Text);
        assert.strictEqual(items[3].kind, vscode.CompletionItemKind.Field);
        assert.match((items[3].documentation as vscode.MarkdownString).value, /NULL/);
    });

    test('quotes global and pipeline names and tolerates one unboxed name', async () => {
        const globals = await complete('my|');
        assert.strictEqual(globals.find((i) => i.label === 'my value')?.insertText, '`my value`');
        Object.assign(owner.workspaceData.globalenv.obj, { names: 'a b' });
        const columns = await complete('obj %>% select(|', '(');
        assert.strictEqual(columns.length, 1);
        assert.strictEqual(columns[0].insertText, '`a b`');
        const bracket = await complete('obj[|', '[');
        assert.deepStrictEqual(
            bracket.map((i) => i.label),
            ['a b'],
        );
    });

    test('does not use unavailable session data', async () => {
        owner.workspaceUnavailable = 'restarting';
        assert.deepStrictEqual(await complete('obj$|', '$'), []);
    });

    test('discards a result from an outdated workspace revision', async () => {
        owner.requester = () => {
            owner.workspaceData.revision = 2;
            return Promise.resolve(elements);
        };
        assert.deepStrictEqual(await complete('obj$|', '$'), []);
    });
});
