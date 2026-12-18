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
    const members = new LiveCompletionItemProvider('members');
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
        const selected =
            triggerCharacter === '$' ||
            triggerCharacter === '@' ||
            (!triggerCharacter && /[$@]/.test(code))
                ? members
                : provider;
        return selected.provideCompletionItems(doc, doc.positionAt(offset), cancellation.token, {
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

    test('handles manual and retriggered members without injecting session globals', async () => {
        for (const code of ['obj$dr|aw', 'obj@dr|aw']) {
            const items = await complete(code);
            assert.deepStrictEqual(
                items.map((item) => item.label),
                elements.map((item) => item.name),
            );
            assert.deepStrictEqual(items[0].range, new vscode.Range(0, 4, 0, 8));
        }
    });
    test('uses only the access chain to the left of a quoted partial member', async () => {
        const request = sandbox.spy(owner, 'requester');
        const items = await complete('f(`my value` $ a @ `b| c`)');
        assert.strictEqual(items[0].label, 'draw');
        assert.strictEqual(items[0].filterText, '`draw`');
        assert.strictEqual(items[1].filterText, '`a b`');
        sinon.assert.calledOnceWithExactly(request, {
            method: 'completion',
            params: { expr: '`my value`$a', trigger: '@' },
        });
    });
    test('never requests members in a comment, string, namespace or call result', async () => {
        const request = sandbox.spy(owner, 'requester');
        for (const code of ['# x$|', '"x$|"', 'pkg::x$|', 'f()$|', 'x["a"]$|']) {
            assert.deepStrictEqual(await complete(code, '$'), [], code);
        }
        sinon.assert.notCalled(request);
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
