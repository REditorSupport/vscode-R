import * as assert from 'node:assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import * as session from '../../session';
import * as util from '../../util';
import * as completions from '../../completions';
import {
    acknowledgeEditorSelection,
    executeEditorCommand,
    waitForEditorState,
} from '../common/editorState';

suite('Complete from R Session', () => {
    let sandbox: sinon.SinonSandbox;
    let editor: vscode.TextEditor;
    let owner: session.Session;
    setup(async () => {
        sandbox = sinon.createSandbox();
        owner = {
            workspaceData: {
                globalenv: { x: { type: 'list', class: 'list', str: 'list' } },
                revision: 1,
            },
            requester: () => Promise.resolve([{ name: 'new column', type: 'unknown', str: '' }]),
        } as unknown as session.Session;
        sandbox.stub(session, 'sessionForDocument').callsFake(() => owner);
        sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined);
        const doc = await vscode.workspace.openTextDocument({
            language: 'r',
            content: 'x$neSuffix',
        });
        editor = await vscode.window.showTextDocument(doc);
        await acknowledgeEditorSelection(editor, new vscode.Selection(0, 4, 0, 4));
    });
    teardown(async () => {
        sandbox.restore();
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    });
    function select(action: () => void = () => {}) {
        sandbox.stub(vscode.window, 'showQuickPick').callsFake((items) => {
            action();
            return Promise.resolve(items).then((rows) => rows[0]);
        });
    }
    test('typing a member trigger replaces the previous global suggestions', async () => {
        const registration = completions.registerSessionCompletionProviders();
        const request = sandbox.spy(owner, 'requester');
        const provide = sandbox.spy(
            completions.LiveCompletionItemProvider.prototype,
            'provideCompletionItems',
        );
        try {
            await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
            owner.workspaceData.globalenv['x$sticky'] = {
                type: 'list',
                class: 'list',
                str: 'list',
            };
            await editor.edit((edit) => edit.replace(editor.document.lineAt(0).range, 'x'));
            await acknowledgeEditorSelection(editor, new vscode.Selection(0, 1, 0, 1));
            await vscode.commands.executeCommand('editor.action.triggerSuggest');
            await waitForEditorState(() => provide.called, 'Expected global suggestions');
            await Promise.all(provide.returnValues);
            await new Promise((resolve) => setTimeout(resolve, 150));
            await executeEditorCommand(editor, 'type', '$');
            await waitForEditorState(
                () => request.called,
                'Expected session member lookup after a global list',
            );
            assert.deepStrictEqual(request.firstCall.args[0], {
                method: 'completion',
                params: { expr: 'x', trigger: '$' },
            });
        } finally {
            await vscode.commands.executeCommand('hideSuggestWidget');
            registration.dispose();
        }
    });

    test('bypasses other providers and replaces the entire partial member with a quoted name', async () => {
        select();
        await completions.completeFromSession();
        assert.strictEqual(editor.document.getText(), 'x$`new column`');
    });
    for (const [code, expected] of [
        ['f(x$`ab|, y = 1)', 'f(x$abc, y = 1)'],
        ['f(x$`ab| suffix`, y = 1)', 'f(x$abc, y = 1)'],
        ['f(x@`ab|, y = 1)', 'f(x@abc, y = 1)'],
        ['x$`ab| + trailing\\`', 'x$abc + trailing\\`'],
        ['x$`ab|\\` suffix` + 1', 'x$abc + 1'],
        ['x$`|` + 1', 'x$abc + 1'],
    ]) {
        for (const path of ['fallback', 'picker']) {
            test(`${path} preserves surrounding code in ${code}`, async () => {
                owner.requester = () =>
                    Promise.resolve([{ name: 'abc', type: 'integer', str: 'integer' }]);
                const cursor = code.indexOf('|');
                await editor.edit((edit) =>
                    edit.replace(editor.document.lineAt(0).range, code.replace('|', '')),
                );
                await acknowledgeEditorSelection(
                    editor,
                    new vscode.Selection(0, cursor, 0, cursor),
                );
                if (path === 'picker') {
                    select();
                    await completions.completeFromSession();
                } else {
                    const provider = new completions.LiveCompletionItemProvider('members');
                    const cancellation = new vscode.CancellationTokenSource();
                    try {
                        const [item] = await provider.provideCompletionItems(
                            editor.document,
                            editor.selection.active,
                            cancellation.token,
                            {
                                triggerKind: vscode.CompletionTriggerKind.Invoke,
                                triggerCharacter: undefined,
                            },
                        );
                        const { range, insertText } = item;
                        assert.ok(range instanceof vscode.Range && typeof insertText === 'string');
                        await editor.edit((edit) => edit.replace(range, insertText));
                    } finally {
                        cancellation.dispose();
                    }
                }
                assert.strictEqual(editor.document.getText(), expected);
            });
        }
    }
    test('does not offer a member from the preceding statement', async () => {
        const request = sandbox.spy(owner, 'requester');
        await editor.edit((edit) => edit.replace(editor.document.lineAt(0).range, 'x\n$ne'));
        await acknowledgeEditorSelection(editor, new vscode.Selection(1, 3, 1, 3));
        select();
        await completions.completeFromSession();
        sinon.assert.notCalled(request);
        assert.strictEqual(editor.document.lineAt(1).text, '$ne');
    });

    test('explains the scan limit when the member is too far into the script', async () => {
        const request = sandbox.spy(owner, 'requester');
        await editor.edit((edit) =>
            edit.replace(editor.document.lineAt(0).range, '#' + 'x'.repeat(200000) + '\nx$'),
        );
        await acknowledgeEditorSelection(editor, new vscode.Selection(1, 2, 1, 2));
        await completions.completeFromSession();
        sinon.assert.notCalled(request);
        sinon.assert.calledWithMatch(
            vscode.window.showInformationMessage as sinon.SinonStub,
            /200,000/,
        );
    });

    test('a different session cannot receive an insertion selected from the previous session', async () => {
        select(() => {
            owner = { workspaceData: owner.workspaceData } as session.Session;
        });
        await completions.completeFromSession();
        assert.strictEqual(editor.document.getText(), 'x$neSuffix');
    });
    test('a refreshed workspace invalidates a pending choice', async () => {
        select(() => {
            owner.workspaceData.revision = 2;
        });
        await completions.completeFromSession();
        assert.strictEqual(editor.document.getText(), 'x$neSuffix');
    });
    test('a replacement snapshot from an older session invalidates a pending choice', async () => {
        delete owner.workspaceData.revision;
        select(() => {
            owner.workspaceData = { ...owner.workspaceData };
        });
        await completions.completeFromSession();
        assert.strictEqual(editor.document.getText(), 'x$neSuffix');
    });
    test('explicit member lookup remains available when automatic editor features are off', async () => {
        sandbox.stub(util, 'config').returns({
            get: (key: string) => key !== 'session.editorFeatures',
        } as unknown as vscode.WorkspaceConfiguration);
        select();
        await completions.completeFromSession();
        assert.strictEqual(editor.document.getText(), 'x$`new column`');
    });

    test('disabling global environment observation also disables the picker', async () => {
        sandbox.stub(util, 'config').returns({
            get: (key: string) => key !== 'session.watchGlobalEnvironment',
        } as unknown as vscode.WorkspaceConfiguration);
        select();
        await completions.completeFromSession();
        assert.strictEqual(editor.document.getText(), 'x$neSuffix');
        sinon.assert.notCalled(session.sessionForDocument as sinon.SinonStub);
    });

    test('cancelling the picker leaves the document unchanged', async () => {
        sandbox.stub(vscode.window, 'showQuickPick').resolves(undefined);
        await completions.completeFromSession();
        assert.strictEqual(editor.document.getText(), 'x$neSuffix');
    });
});
