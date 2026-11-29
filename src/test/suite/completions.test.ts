import * as vscode from 'vscode';
import * as sinon from 'sinon';
import * as assert from 'assert';

import * as session from '../../session';
import * as extension from '../../extension';
import * as util from '../../util';
import {
    HelpLinkHoverProvider,
    HoverProvider,
    LiveCompletionItemProvider,
} from '../../completions';

suite('Help link hover', () => {
    let sandbox: sinon.SinonSandbox;
    let aliases: sinon.SinonStub;
    setup(() => {
        sandbox = sinon.createSandbox();
        sandbox.stub(util, 'config').returns({
            get: () => true,
        } as unknown as vscode.WorkspaceConfiguration);
        aliases = sandbox.stub().resolves([]);
        sandbox.stub(extension, 'globalRHelp').value({ getMatchingAliases: aliases });
    });
    teardown(() => sandbox.restore());

    test('webR project sources, session files and bound notebook inputs never request native help aliases', async () => {
        const provider = new HelpLinkHoverProvider();
        const source = await vscode.workspace.openTextDocument({
            language: 'r',
            content:
                'm <- lm(mpg ~ ., data = mtcars)\nsummary(m)\npar(mfrow = c(2, 2), mar = c(3, 3, 2, 2))\nplot(m)',
        });
        const binding = sandbox.stub(session, 'boundSessionForDocument');
        for (const scheme of [
            'vscode-r-project',
            'vscode-r-webr',
            'vscode-interactive-input',
            'vscode-notebook-cell',
        ]) {
            const uri = vscode.Uri.from({ scheme, path: '/analysis.R' });
            if (scheme === 'vscode-interactive-input' || scheme === 'vscode-notebook-cell') {
                binding.withArgs(uri).returns({ interactiveProvider: 'webr' } as session.Session);
            }
            const doc = Object.create(source, { uri: { value: uri } }) as vscode.TextDocument;
            for (const [line, col] of [
                [0, 6],
                [1, 2],
                [2, 1],
                [3, 2],
            ]) {
                assert.strictEqual(
                    await provider.provideHover(doc, new vscode.Position(line, col)),
                    null,
                );
            }
        }
        sinon.assert.notCalled(aliases);
        aliases.resolves([{ package: 'stats', name: 'lm', alias: 'lm' }]);
        const nativeInput = vscode.Uri.from({
            scheme: 'vscode-interactive-input',
            path: '/native.R',
        });
        binding.withArgs(nativeInput).returns({ interactiveProvider: 'arf' } as session.Session);
        const input = Object.create(source, { uri: { value: nativeInput } }) as vscode.TextDocument;
        for (const doc of [source, input]) {
            const hover = await provider.provideHover(doc, new vscode.Position(0, 6));
            assert.ok(hover);
            assert.match(
                (hover.contents[0] as vscode.MarkdownString).value,
                /stats::lm.*command:r\.helpPanel\.openForPath/,
            );
        }
        assert.deepEqual(aliases.args, [['lm'], ['lm']]);
    });

    test('punctuation does not look up the entire document as a help alias', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'r',
            content: '# comment\nx <- 1',
        });
        const hover = await new HelpLinkHoverProvider().provideHover(
            document,
            new vscode.Position(0, 0),
        );
        assert.strictEqual(hover, null);
        sinon.assert.notCalled(aliases);
    });

    test('an unmatched alias contributes no empty hover', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'r',
            content: 'unknown_function()',
        });
        assert.strictEqual(
            await new HelpLinkHoverProvider().provideHover(document, new vscode.Position(0, 5)),
            null,
        );
        sinon.assert.calledOnceWithExactly(aliases, 'unknown_function');
    });

    test('cancellation discards a pending help alias lookup', async () => {
        let finish!: (value: unknown[]) => void;
        aliases.returns(
            new Promise<unknown[]>((resolve) => {
                finish = resolve;
            }),
        );
        const document = await vscode.workspace.openTextDocument({
            language: 'r',
            content: 'sum()',
        });
        const cancellation = new vscode.CancellationTokenSource();
        try {
            const hover = new HelpLinkHoverProvider().provideHover(
                document,
                new vscode.Position(0, 1),
                cancellation.token,
            );
            cancellation.cancel();
            finish([{ package: 'base', alias: 'sum', name: 'sum' }]);
            assert.strictEqual(await hover, null);
        } finally {
            cancellation.dispose();
        }
    });
});

suite('Session hover and completion', () => {
    let sandbox: sinon.SinonSandbox;
    let sessionRequest: sinon.SinonStub;

    const content = 'rm(list = ls())\n# comment\nx <- list(a = 1)\nf()$\n';

    setup(() => {
        sandbox = sinon.createSandbox();
        sandbox
            .stub(session, 'workspaceData')
            .value({ search: [], loaded_namespaces: [], globalenv: {} });
        sandbox
            .stub(session, 'activeSession')
            .value({ workspaceData: { search: [], loaded_namespaces: [], globalenv: {} } });
        sandbox.stub(session, 'globalPipePath').value('/tmp/vscode-r-test.sock');
        sessionRequest = sandbox.stub(session, 'sessionRequest').resolves(undefined);
    });

    teardown(() => {
        sandbox.restore();
    });

    async function openDocument(): Promise<vscode.TextDocument> {
        return vscode.workspace.openTextDocument({ language: 'r', content });
    }

    test('hover on a word sends only that expression', async () => {
        const document = await openDocument();
        await new HoverProvider().provideHover(document, new vscode.Position(2, 0));

        sinon.assert.calledOnceWithExactly(
            sessionRequest,
            { method: 'hover', params: { expr: 'x' } },
            session.activeSession,
        );
    });

    test('hover on punctuation sends no request', async () => {
        const document = await openDocument();
        const hover = await new HoverProvider().provideHover(document, new vscode.Position(1, 0));

        assert.strictEqual(hover, null);
        sinon.assert.notCalled(sessionRequest);
    });

    test('cancelled hover releases its native request wait', async () => {
        const document = await openDocument();
        const cancellation = new vscode.CancellationTokenSource();
        let signal!: AbortSignal;
        sessionRequest.callsFake((_data, _target, options: { signal: AbortSignal }) => {
            signal = options.signal;
            return new Promise((resolve) => {
                signal.addEventListener('abort', () => resolve(undefined), { once: true });
            });
        });
        try {
            const hover = new HoverProvider().provideHover(
                document,
                new vscode.Position(2, 0),
                cancellation.token,
            );
            await new Promise((resolve) => setImmediate(resolve));
            sinon.assert.calledOnce(sessionRequest);
            cancellation.cancel();
            assert.equal(await hover, null);
            assert.equal(signal.aborted, true);
        } finally {
            cancellation.dispose();
        }
    });

    test('completed hover disposes its cancellation subscription', async () => {
        const document = await openDocument();
        const cancellation = new vscode.CancellationTokenSource();
        sessionRequest.resolves({ str: 'integer, length 1' });
        try {
            const hover = await new HoverProvider().provideHover(
                document,
                new vscode.Position(2, 0),
                cancellation.token,
            );
            assert.ok(hover);
            const signal = (sessionRequest.firstCall.args[2] as { signal: AbortSignal }).signal;
            cancellation.cancel();
            assert.equal(signal.aborted, false);
        } finally {
            cancellation.dispose();
        }
    });

    test('hover awaits fresh metadata from its owning workspace', async () => {
        const document = await openDocument();
        let finish!: () => void;
        const refreshed = new Promise<void>((resolve) => {
            finish = resolve;
        });
        sandbox.stub(session, 'ensureSessionWorkspace').returns(refreshed);
        const hover = new HoverProvider().provideHover(document, new vscode.Position(2, 0));
        session.activeSession!.workspaceData.globalenv.x = {
            class: 'function',
            type: 'closure',
            length: 1,
            str: 'function (new_arg)',
        };
        finish();
        const result = await hover;
        assert.ok(result);
        assert.ok((result.contents[0] as vscode.MarkdownString).value.includes('new_arg'));
        sinon.assert.notCalled(sessionRequest);
    });

    test('cached function hover remains available while workspace refresh waits for busy R', async () => {
        const document = await openDocument();
        let finish!: () => void;
        sandbox.stub(session, 'ensureSessionWorkspace').returns(
            new Promise<void>((resolve) => {
                finish = resolve;
            }),
        );
        session.activeSession!.workspaceData.globalenv.x = {
            class: 'function',
            type: 'closure',
            length: 1,
            str: 'function (cached_arg)',
        };
        try {
            const hover = await new HoverProvider().provideHover(
                document,
                new vscode.Position(2, 0),
            );
            assert.ok(hover);
            assert.ok((hover.contents[0] as vscode.MarkdownString).value.includes('cached_arg'));
            sinon.assert.notCalled(sessionRequest);
        } finally {
            finish();
        }
    });

    test('hover cancels while awaiting dirty workspace metadata', async () => {
        const document = await openDocument();
        const cancellation = new vscode.CancellationTokenSource();
        let finish!: () => void;
        sandbox.stub(session, 'ensureSessionWorkspace').returns(
            new Promise<void>((resolve) => {
                finish = resolve;
            }),
        );
        try {
            const hover = new HoverProvider().provideHover(
                document,
                new vscode.Position(2, 0),
                cancellation.token,
            );
            cancellation.cancel();
            assert.equal(await hover, null);
            sinon.assert.notCalled(sessionRequest);
        } finally {
            finish();
            cancellation.dispose();
        }
    });

    test('cancelled member completion releases its native request wait', async () => {
        const document = await vscode.workspace.openTextDocument({ language: 'r', content: 'x$' });
        const cancellation = new vscode.CancellationTokenSource();
        let signal!: AbortSignal;
        sessionRequest.callsFake((_data, _target, options: { signal: AbortSignal }) => {
            signal = options.signal;
            return new Promise((resolve) => {
                signal.addEventListener('abort', () => resolve(undefined), { once: true });
            });
        });
        try {
            const items = new LiveCompletionItemProvider().provideCompletionItems(
                document,
                new vscode.Position(0, 2),
                cancellation.token,
                {
                    triggerKind: vscode.CompletionTriggerKind.TriggerCharacter,
                    triggerCharacter: '$',
                },
            );
            await new Promise((resolve) => setImmediate(resolve));
            sinon.assert.calledOnce(sessionRequest);
            cancellation.cancel();
            assert.deepEqual(await items, []);
            assert.equal(signal.aborted, true);
        } finally {
            cancellation.dispose();
        }
    });

    test('completion after a call result sends no request', async () => {
        const document = await openDocument();
        const token = new vscode.CancellationTokenSource().token;
        const items = await new LiveCompletionItemProvider().provideCompletionItems(
            document,
            new vscode.Position(3, 4),
            token,
            { triggerKind: vscode.CompletionTriggerKind.TriggerCharacter, triggerCharacter: '$' },
        );

        assert.deepStrictEqual(items, []);
        sinon.assert.notCalled(sessionRequest);
    });
});

suite('Session pipeline completion', () => {
    let sandbox: sinon.SinonSandbox;
    let cancellation: vscode.CancellationTokenSource;
    let request: sinon.SinonStub;

    setup(() => {
        sandbox = sinon.createSandbox();
        cancellation = new vscode.CancellationTokenSource();
        const object = (names: string[]) => ({
            class: ['data.frame'],
            type: 'list',
            length: names.length,
            str: 'data.frame',
            names,
        });
        const workspaceData: session.WorkspaceData = {
            search: [],
            loaded_namespaces: [],
            globalenv: {
                raw: object(['sample', 'umi1']),
                other: object(['other_column']),
                'raw data': object(['quoted_column']),
                数据: object(['unicode_column']),
            },
        };
        sandbox.stub(session, 'sessionForDocument').returns({ workspaceData } as session.Session);
        request = sandbox.stub(session, 'sessionRequest');
    });

    teardown(() => {
        cancellation.dispose();
        sandbox.restore();
    });

    const cases: [string, string[]][] = [
        ['raw %>% select(<cursor>)', ['sample', 'umi1']],
        ['(\n raw %>% select(<cursor>)\n)', ['sample', 'umi1']],
        ['(\n (\n raw\n |> select(<cursor>)\n )\n)', ['sample', 'umi1']],
        ['result <- (\n raw %<>% select(<cursor>)\n)', ['sample', 'umi1']],
        ['print(raw %T>% select(<cursor>))', ['sample', 'umi1']],
        ['raw %>% select(a, <cursor>)', ['sample', 'umi1']],
        ['raw %>% mutate(x = other |> select(<cursor>))', ['other_column']],
        ['raw %>% { . %>% select(<cursor>) }', ['sample', 'umi1']],
        ['raw %>% mutate(x = other %>% { . %>% select(<cursor>) })', ['other_column']],
        ['list(raw %>% select(a), other %>% select(<cursor>))', ['other_column']],
        ['raw %>% mutate(x = other %>% select(a), y = sum(<cursor>))', ['sample', 'umi1']],
        ['`raw data` %>% select(<cursor>)', ['quoted_column']],
        ['数据 |> select(<cursor>)', ['unicode_column']],
        ['raw %>% select(a); select(<cursor>)', []],
        ['list(raw %>% select(a), select(<cursor>))', []],
        ['raw %>% select(a) + select(<cursor>)', []],
        ['identity(raw) %>% select(<cursor>)', []],
        ['raw %>% mutate(x = identity(other) %>% select(<cursor>))', []],
        ['raw %>% mutate(note = "other %>% select(<cursor>)")', []],
        ['raw %>% mutate( # comment <cursor>\n)', []],
        ['select(<cursor>); raw %>% select(a)', []],
        [
            'f <- function(x) { other %>% select(a) }\n(raw\n |> select(<cursor>))',
            ['sample', 'umi1'],
        ],
    ];

    for (const [content, expected] of cases) {
        test(`completes ${JSON.stringify(content)}`, async () => {
            const offset = content.indexOf('<cursor>');
            const document = await vscode.workspace.openTextDocument({
                language: 'r',
                content: content.replace('<cursor>', ''),
            });
            const before = content.slice(0, offset).trimEnd();
            const trigger = before.endsWith(',') ? ',' : '(';
            const items = await new LiveCompletionItemProvider().provideCompletionItems(
                document,
                document.positionAt(offset),
                cancellation.token,
                {
                    triggerKind: vscode.CompletionTriggerKind.TriggerCharacter,
                    triggerCharacter: trigger,
                },
            );
            assert.deepStrictEqual(
                items.map((item) => item.label),
                expected,
            );
            assert.ok(items.every((item) => item.detail === '[session]'));
            sinon.assert.notCalled(request);
        });
    }

    for (const [code, expected] of [
        ['(\n raw\n |> select(<cursor>)\n)', ['sample', 'umi1']],
        ['select(<cursor>)', []],
    ] as [string, string[]][]) {
        test(`completes within the current R Markdown chunk: ${JSON.stringify(code)}`, async () => {
            const content =
                'Text with an unmatched " quote.\n\n```{r}\nother %>% select(a)\n```\n\n```{r}\n' +
                code +
                '\n```';
            const offset = content.indexOf('<cursor>');
            const document = await vscode.workspace.openTextDocument({
                language: 'rmd',
                content: content.replace('<cursor>', ''),
            });
            const items = await new LiveCompletionItemProvider().provideCompletionItems(
                document,
                document.positionAt(offset),
                cancellation.token,
                {
                    triggerKind: vscode.CompletionTriggerKind.TriggerCharacter,
                    triggerCharacter: '(',
                },
            );
            assert.deepStrictEqual(
                items.map((item) => item.label),
                expected,
            );
            sinon.assert.notCalled(request);
        });
    }

    test('VS Code completion requests include the pipeline columns', async () => {
        const content = '(\n raw\n |> select(\n)\n)';
        const document = await vscode.workspace.openTextDocument({ language: 'r', content });
        const provider = vscode.languages.registerCompletionItemProvider(
            { language: 'r', scheme: 'untitled' },
            new LiveCompletionItemProvider(),
            '(',
        );
        try {
            const result = await vscode.commands.executeCommand<vscode.CompletionList>(
                'vscode.executeCompletionItemProvider',
                document.uri,
                document.positionAt(content.indexOf('select(') + 'select('.length),
                '(',
            );
            assert.ok(result);
            const columns = result.items.filter((item) => item.detail === '[session]');
            assert.deepStrictEqual(
                columns.map((item) => item.label),
                ['sample', 'umi1'],
            );
            sinon.assert.notCalled(request);
        } finally {
            provider.dispose();
        }
    });

    test('cancellation suppresses pipeline completion', async () => {
        cancellation.cancel();
        const document = await vscode.workspace.openTextDocument({
            language: 'r',
            content: 'raw |> select(',
        });
        const items = await new LiveCompletionItemProvider().provideCompletionItems(
            document,
            document.positionAt(document.getText().length),
            cancellation.token,
            { triggerKind: vscode.CompletionTriggerKind.TriggerCharacter, triggerCharacter: '(' },
        );
        assert.deepStrictEqual(items, []);
        sinon.assert.notCalled(request);
    });

    test('cancellation can interrupt a large document completion', async () => {
        const content = 'value <- mean(1:10)\n'.repeat(10000) + 'raw |> select(';
        const document = await vscode.workspace.openTextDocument({ language: 'r', content });
        const pending = new LiveCompletionItemProvider().provideCompletionItems(
            document,
            document.positionAt(content.length),
            cancellation.token,
            { triggerKind: vscode.CompletionTriggerKind.TriggerCharacter, triggerCharacter: '(' },
        );
        setImmediate(() => cancellation.cancel());
        assert.deepStrictEqual(await pending, []);
        assert.ok(cancellation.token.isCancellationRequested);
        sinon.assert.notCalled(request);
    });

    test('a document edit during scanning suppresses stale pipeline columns', async () => {
        const content = 'value <- mean(1:10)\n'.repeat(10000) + 'raw |> select(';
        const realDocument = await vscode.workspace.openTextDocument({ language: 'r', content });
        let version = 1;
        const document = {
            languageId: 'r',
            uri: realDocument.uri,
            get version() {
                return version;
            },
            getText: (range?: vscode.Range) => realDocument.getText(range),
        } as vscode.TextDocument;
        const pending = new LiveCompletionItemProvider().provideCompletionItems(
            document,
            realDocument.positionAt(content.length),
            cancellation.token,
            { triggerKind: vscode.CompletionTriggerKind.TriggerCharacter, triggerCharacter: '(' },
        );
        setImmediate(() => {
            version++;
        });
        assert.deepStrictEqual(await pending, []);
        assert.strictEqual(version, 2);
        sinon.assert.notCalled(request);
    });
});
