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

    test('Workspace actions ignore missing and malformed tree items', async () => {
        const warn = sandbox.stub(vscode.window, 'showWarningMessage');
        for (const command of ['r.workspaceViewer.view', 'r.workspaceViewer.remove']) {
            await vscode.commands.executeCommand(command);
            await vscode.commands.executeCommand(command, null);
            await vscode.commands.executeCommand(command, { owner: {}, rootName: 'x', label: [] });
        }
        sinon.assert.notCalled(warn);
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

    test('chunk commands ignore malformed lists without falling back to the editor', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'r',
            content: '# %%\nx <- 1\n# %%\ny <- 2',
        });
        const selection = new vscode.Selection(0, 0, 0, 0);
        const editor = { document, selection };
        sandbox.stub(vscode.window, 'activeTextEditor').value(editor);
        const chunks = getChunks(document);
        const missingRange = { ...chunks[1], codeRange: undefined };
        const staleEnd = { ...chunks[1], endLine: document.lineCount };
        for (const command of [
            'r.selectCurrentChunk',
            'r.goToPreviousChunk',
            'r.goToNextChunk',
            'r.runCurrentChunk',
            'r.runCurrentChunkAndMove',
            'r.runPreviousChunk',
            'r.runNextChunk',
            'r.runAboveChunks',
            'r.runCurrentAndBelowChunks',
            'r.runBelowChunks',
            'r.runAllChunks',
        ]) {
            for (const arg of [
                null,
                {},
                [null],
                [chunks[0], missingRange],
                [chunks[0], staleEnd],
            ]) {
                await vscode.commands.executeCommand(command, arg, 0);
                assert.strictEqual(editor.selection, selection, command);
                sinon.assert.notCalled(sendText);
            }
        }

        await vscode.commands.executeCommand('r.runCurrentChunk', chunks, document.lineCount);
        sinon.assert.notCalled(sendText);

        await vscode.commands.executeCommand('r.runCurrentChunk');
        await vscode.commands.executeCommand('r.runCurrentChunk', chunks, 2);
        assert.deepStrictEqual(sendText.args, [['x <- 1'], ['y <- 2']]);
    });

    test('r.runChunks rejects malformed ranges without consuming R Markdown parameters', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'rmd',
            content: '---\nparams:\n  n: 2\n---\n```{r}\ny <- params$n\n```',
        });
        sandbox.stub(vscode.window, 'activeTextEditor').value({ document });
        const range = document.lineAt(5).range;
        await vscode.commands.executeCommand('r.runChunks');
        const fractional = new vscode.Range(0.5, 0, 1, 0);
        const pastLastLine = new vscode.Range(0, 0, document.lineCount, 0);
        const pastLastColumn = range.with({ end: range.end.translate(0, 1) });
        for (const arg of [
            null,
            {},
            [],
            [undefined],
            [range, null],
            [fractional],
            [range, pastLastLine],
            [pastLastColumn],
        ]) {
            await vscode.commands.executeCommand('r.runChunks', arg);
        }
        sinon.assert.notCalled(sendText);

        await vscode.commands.executeCommand('r.runChunks', [range]);
        assert.deepStrictEqual(sendText.args, [['params <- list(n = 2)'], ['y <- params$n']]);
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
