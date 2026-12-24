import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { getChunks } from '../../rmarkdown/chunks';

suite('R command context', () => {
    let sandbox: sinon.SinonSandbox;
    let sendText: sinon.SinonStub;

    setup(() => {
        sandbox = sinon.createSandbox();
        sendText = sandbox.stub();
        sandbox
            .stub(vscode.window, 'terminals')
            .value([{ name: 'R', show: sandbox.stub(), sendText }]);
    });
    teardown(() => sandbox.restore());

    test('editor commands do nothing without an active editor and Knit warns', async () => {
        sandbox.stub(vscode.window, 'activeTextEditor').value(undefined);
        const warn = sandbox.stub(vscode.window, 'showWarningMessage');
        await vscode.commands.executeCommand('r.runSelection');
        await vscode.commands.executeCommand('r.runCommandWithEditorPath', 'print($$)');
        await vscode.commands.executeCommand('r.runFromLineToEnd');
        await vscode.commands.executeCommand('r.nrow');
        await vscode.commands.executeCommand('r.selectCurrentChunk');
        await vscode.commands.executeCommand('r.knitRmd');
        sinon.assert.calledOnce(warn);
        assert.match(warn.firstCall.args[0], /editor/i);
        sinon.assert.notCalled(sendText);
    });

    test('Create gitignore asks for a workspace folder when none is open', async () => {
        sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);
        const warn = sandbox.stub(vscode.window, 'showWarningMessage');
        await vscode.commands.executeCommand('r.createGitignore');
        sinon.assert.calledOnce(warn);
        assert.match(warn.firstCall.args[0], /folder/i);
    });

    test('Workspace actions tolerate a missing tree item', async () => {
        for (const command of ['r.workspaceViewer.view', 'r.workspaceViewer.remove']) {
            await vscode.commands.executeCommand(command);
            await vscode.commands.executeCommand(command, null);
        }
        sinon.assert.notCalled(sendText);
    });

    test('empty documents have no word or chunk to run or select', async () => {
        const document = await vscode.workspace.openTextDocument({ language: 'plaintext' });
        const selection = new vscode.Selection(0, 0, 0, 0);
        const editor = { document, selection };
        sandbox.stub(vscode.window, 'activeTextEditor').value(editor);
        await vscode.commands.executeCommand('r.runCommandWithSelectionOrWord', 'print($$)');
        await vscode.commands.executeCommand('r.runCurrentChunk');
        await vscode.commands.executeCommand('r.selectCurrentChunk', [], 0);
        assert.strictEqual(editor.selection, selection);
        sinon.assert.notCalled(sendText);
    });

    test('Select Chunk ignores a CodeLens range past the end of the active document', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'r',
            content: '# %%\nx <- 1',
        });
        const chunks = getChunks(document);
        const editor = { document, selection: new vscode.Selection(0, 0, 0, 0) };
        sandbox.stub(vscode.window, 'activeTextEditor').value(editor);
        await vscode.commands.executeCommand('r.selectCurrentChunk', chunks, 0);
        assert.strictEqual(document.getText(editor.selection), document.getText());
        editor.document = await vscode.workspace.openTextDocument({ language: 'r' });
        editor.selection = new vscode.Selection(0, 0, 0, 0);
        await vscode.commands.executeCommand('r.selectCurrentChunk', chunks, 0);
        assert.ok(editor.selection.isEmpty);
    });

    for (const [command, expression, expected] of [
        ['r.runCommand', 'print(1)', 'print(1)'],
        ['r.runCommandWithSelectionOrWord', 'print($$)', 'print(iris)'],
        ['r.runCommandWithEditorPath', 'source("$$")', 'source("plot.R")'],
    ]) {
        test(`${command} requires an R expression before saving or executing`, async () => {
            const save = sandbox.stub().resolves(true);
            sandbox.stub(vscode.window, 'activeTextEditor').value({
                document: {
                    uri: vscode.Uri.file('/plot.R'),
                    getText: () => 'iris',
                    fileName: 'plot.R',
                    isDirty: true,
                    save,
                },
                selection: new vscode.Selection(0, 0, 0, 4),
            });
            await vscode.commands.executeCommand(command);
            for (const arg of [null, {}, '', '  ']) {
                await vscode.commands.executeCommand(command, arg);
            }
            sinon.assert.notCalled(save);
            sinon.assert.notCalled(sendText);

            await vscode.commands.executeCommand(command, expression);
            sinon.assert.calledOnceWithExactly(sendText, expected);
            assert.strictEqual(save.called, command === 'r.runCommandWithEditorPath');
        });
    }
});
