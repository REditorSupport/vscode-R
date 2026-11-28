import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { getWordOrSelection } from '../../selection';
import { createEditorRunCommands } from '../../editorRunCommands';

suite('Word execution selection', () => {
    test('a command template uses the captured source URI and literal selection', async () => {
        const sandbox = sinon.createSandbox();
        const uri = vscode.Uri.parse('vscode-r-webr:/project.R');
        sandbox.stub(vscode.window, 'activeTextEditor').value({
            selection: new vscode.Selection(0, 0, 0, 4),
            document: { uri, getText: () => '"$&"' },
        });
        const prompt = sandbox.stub(vscode.window, 'showInputBox');
        const submit = sandbox.stub().resolves();
        try {
            const run = createEditorRunCommands(submit)['r.runCommandWithSelectionOrWord'];
            prompt.onFirstCall().resolves('c($$, $$)');
            prompt.onSecondCall().resolves(undefined);
            await run();
            sinon.assert.calledOnceWithExactly(submit, 'c("$&", "$&")', uri);
            await run();
            sinon.assert.calledOnce(submit);
            await run('print($$)');
            sinon.assert.calledWithExactly(submit, 'print("$&")', uri);
            sinon.assert.calledTwice(prompt);
        } finally {
            sandbox.restore();
        }
    });

    test('a cursor outside a word never selects the entire document', () => {
        const sandbox = sinon.createSandbox();
        const getText = sandbox.stub().returns('dangerous_full_document()');
        sandbox.stub(vscode.window, 'activeTextEditor').value({
            selection: new vscode.Selection(0, 0, 0, 0),
            document: { getWordRangeAtPosition: () => undefined, getText },
        });
        try {
            assert.strictEqual(getWordOrSelection(), undefined);
            sinon.assert.notCalled(getText);
        } finally {
            sandbox.restore();
        }
    });
});
