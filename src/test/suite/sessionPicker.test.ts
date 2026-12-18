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
