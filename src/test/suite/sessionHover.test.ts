import * as assert from 'node:assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import * as session from '../../session';
import * as util from '../../util';
import { HoverProvider, LiveCompletionItemProvider } from '../../completions';
import { completionMiddleware } from '../../completionMiddleware';
import { SessionSignatureHelpProvider } from '../../signatureHelp';

suite('Independent R session editor providers', () => {
    const hover = new HoverProvider();
    const signatures = new SessionSignatureHelpProvider();
    let sandbox: sinon.SinonSandbox;
    let token: vscode.CancellationTokenSource;
    let owner: session.Session;
    const open = (content: string) => vscode.workspace.openTextDocument({ language: 'r', content });
    const contents = (result: vscode.Hover | null) =>
        result?.contents
            .map((entry) => (typeof entry === 'string' ? entry : entry.value))
            .join('\n') ?? '';

    setup(() => {
        sandbox = sinon.createSandbox();
        token = new vscode.CancellationTokenSource();
        owner = {
            workspaceData: {
                revision: 1,
                globalenv: { draw: { type: 'closure', str: 'function (width)' } },
            },
            requester: () => Promise.resolve({ str: 'int 42' }),
        } as unknown as session.Session;
        sandbox.stub(session, 'sessionForDocument').callsFake(() => owner);
    });

    teardown(() => {
        token.dispose();
        sandbox.restore();
    });

    test('labels cached function and inspected member hovers as session observations', async () => {
        const cached = await hover.provideHover(await open('draw'), new vscode.Position(0, 1));
        assert.match(contents(cached), /R session[\s\S]*function \(width\)/);
        const member = await hover.provideHover(await open('x$draw'), new vscode.Position(0, 3));
        assert.match(contents(member), /R session[\s\S]*int 42/);
        assert.deepStrictEqual(member?.range, new vscode.Range(0, 0, 0, 6));
    });

    test('inspects only the chain through the selected member, preserving quoted names', async () => {
        const request = sandbox.spy(owner, 'requester');
        const doc = await open('f(`my data`$x @ draw$next)');
        await hover.provideHover(doc, new vscode.Position(0, 18));
        sinon.assert.calledOnceWithExactly(request, {
            method: 'hover',
            params: { expr: '`my data`$x@draw' },
        });
    });

    test('avoids session inspection in comments, strings and qualified names', async () => {
        const request = sandbox.spy(owner, 'requester');
        for (const code of [
            '# draw',
            '"draw"',
            'pkg::draw',
            'draw::f',
            'pkg:::draw$x',
            'f()$draw',
        ]) {
            const document = await open(code);
            const position = document.positionAt(code.indexOf('draw') + 1);
            assert.strictEqual(await hover.provideHover(document, position), null, code);
        }
        sinon.assert.notCalled(request);
    });

    test('rejects a cross-statement path but keeps an explicit continuation', async () => {
        const request = sandbox.spy(owner, 'requester');
        const invalid = await open('x # end of expression\n$child@draw');
        assert.strictEqual(await hover.provideHover(invalid, new vscode.Position(1, 9)), null);
        sinon.assert.notCalled(request);
        const valid = await open('x$ # continuation\nchild@draw');
        const result = await hover.provideHover(valid, new vscode.Position(1, 8));
        assert.ok(result);
        sinon.assert.calledOnceWithExactly(request, {
            method: 'hover',
            params: { expr: 'x$child@draw' },
        });
    });

    test('skips session lookup for an oversized hover region', async () => {
        const document = await open('#' + 'x'.repeat(200000) + '\ndraw');
        assert.strictEqual(await hover.provideHover(document, new vscode.Position(1, 1)), null);
        sinon.assert.notCalled(session.sessionForDocument as sinon.SinonStub);
    });

    test('drops an inspected summary when its workspace revision changes', async () => {
        owner.requester = () => {
            owner.workspaceData.revision = 2;
            return Promise.resolve({ str: 'obsolete' });
        };
        const document = await open('x$draw');
        assert.strictEqual(await hover.provideHover(document, new vscode.Position(0, 3)), null);
    });

    test('a workspace that becomes unavailable during refresh cannot supply a hover', async () => {
        sandbox.stub(session, 'ensureSessionWorkspace').callsFake(() => {
            owner.workspaceUnavailable = 'Disconnected';
            return Promise.resolve();
        });
        assert.strictEqual(
            await hover.provideHover(await open('x'), new vscode.Position(0, 0)),
            null,
        );
    });

    test('a session change while reading a member invalidates the result', async () => {
        owner.requester = () => {
            owner = { workspaceData: owner.workspaceData } as session.Session;
            return Promise.resolve({ str: 'wrong owner' });
        };
        const document = await open('x$draw');
        assert.strictEqual(await hover.provideHover(document, new vscode.Position(0, 3)), null);
    });

    test('empty signatures yield to the editor without consulting the session inside the client', async () => {
        const document = await open('draw(');
        const provide = completionMiddleware.provideSignatureHelp;
        assert.ok(provide);
        const invoke = (result: vscode.SignatureHelp) =>
            provide(
                document,
                new vscode.Position(0, 5),
                {
                    triggerKind: vscode.SignatureHelpTriggerKind.Invoke,
                    triggerCharacter: undefined,
                    activeSignatureHelp: undefined,
                    isRetrigger: false,
                },
                token.token,
                () => result,
            );
        const source = new vscode.SignatureHelp();
        source.signatures = [new vscode.SignatureInformation('draw(x)')];
        assert.strictEqual(await invoke(source), source);
        assert.strictEqual(await invoke(new vscode.SignatureHelp()), undefined);
        sinon.assert.notCalled(session.sessionForDocument as sinon.SinonStub);
    });

    for (const setting of ['session.watchGlobalEnvironment', 'session.editorFeatures']) {
        test(`disabling ${setting} skips automatic session providers before looking up a session`, async () => {
            sandbox.stub(util, 'config').returns({
                get: (key: string) => key !== setting,
            } as unknown as vscode.WorkspaceConfiguration);
            const document = await open('draw(');
            const members = await open('x$');
            for (const [provider, doc] of [
                [new LiveCompletionItemProvider(), document],
                [new LiveCompletionItemProvider('members'), members],
            ] as const) {
                assert.deepStrictEqual(
                    await provider.provideCompletionItems(
                        doc,
                        doc.positionAt(doc.getText().length),
                        token.token,
                        {
                            triggerKind: vscode.CompletionTriggerKind.Invoke,
                            triggerCharacter: undefined,
                        },
                    ),
                    [],
                );
            }
            assert.strictEqual(await hover.provideHover(document, new vscode.Position(0, 1)), null);
            assert.strictEqual(
                await signatures.provideSignatureHelp(
                    document,
                    new vscode.Position(0, 5),
                    token.token,
                ),
                undefined,
            );
            sinon.assert.notCalled(session.sessionForDocument as sinon.SinonStub);
        });
    }
});
