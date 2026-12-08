import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { completionMiddleware } from '../../completionMiddleware';
import { LiveCompletionItemProvider } from '../../completions';
import { RMarkdownCompletionItemProvider } from '../../rmarkdown';
import * as session from '../../session';

suite('Completion ranges for names with dots', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });
    teardown(() => sandbox.restore());

    async function open(language: string, content: string) {
        const offset = content.indexOf('<cursor>');
        const document = await vscode.workspace.openTextDocument({
            language,
            content: content.replace('<cursor>', ''),
        });
        return { document, position: document.positionAt(offset) };
    }

    /** The cursor's line after accepting a completion, using the range VS Code resolves for it. */
    async function accept(
        language: string,
        content: string,
        label: string,
        provider: vscode.CompletionItemProvider,
    ): Promise<string> {
        const { document, position } = await open(language, content);
        const detail = 'completion range test';
        const registration = vscode.languages.registerCompletionItemProvider(
            { language, scheme: 'untitled' },
            {
                provideCompletionItems: async (...args) => {
                    const result = await provider.provideCompletionItems(...args);
                    assert.ok(Array.isArray(result));
                    result.forEach((item) => (item.detail = detail));
                    return result;
                },
            },
        );
        try {
            const list = await vscode.commands.executeCommand<vscode.CompletionList>(
                'vscode.executeCompletionItemProvider',
                document.uri,
                position,
            );
            const item = list.items.find((i) => i.label === label && i.detail === detail);
            assert.ok(item?.range, `No completion for ${label}`);
            const range = 'inserting' in item.range ? item.range.inserting : item.range;
            const line = document.lineAt(position).text;
            return (
                line.slice(0, range.start.character) +
                ((item.insertText as string | undefined) ?? label) +
                line.slice(range.end.character)
            );
        } finally {
            registration.dispose();
        }
    }

    const languageServer = (label: string): vscode.CompletionItemProvider => ({
        provideCompletionItems: (document, position, token, context) =>
            completionMiddleware.provideCompletionItem!(document, position, context, token, () => [
                new vscode.CompletionItem(label),
            ]),
    });

    for (const [code, label, expected] of [
        ['is.<cursor>', 'is.infinite', 'is.infinite'],
        ['is.nume<cursor>', 'is.numeric', 'is.numeric'],
        ['as.data.fr<cursor>', 'as.data.frame', 'as.data.frame'],
        ['.hid<cursor>', '.hidden', '.hidden'],
        ['summarise(x, .gro<cursor>)', '.groups', 'summarise(x, .groups)'],
        ['..<cursor>', '...', '...'],
        // Names without dots, and completions that match after a dot.
        ['geo<cursor>', 'geom_point', 'geom_point'],
        ['infinite<cursor>', 'is.infinite', 'is.infinite'],
        // The name ends at operators.
        ['stats::as.f<cursor>', 'as.formula', 'stats::as.formula'],
        ['df$col.n<cursor>', 'col.name', 'df$col.name'],
        ['!is.n<cursor>', 'is.na', '!is.na'],
        ['x-is.n<cursor>', 'is.na', 'x-is.na'],
        ['x%in%is.n<cursor>', 'is.na', 'x%in%is.na'],
        ['?is.n<cursor>', 'is.na', '?is.na'],
        // Inserting keeps the text after the cursor.
        ['is.n<cursor>umeric', 'is.null', 'is.nullumeric'],
    ]) {
        test(`language server completion in R Markdown: ${code}`, async () => {
            const content = `\`\`\`{r}\n${code}\n\`\`\``;
            assert.strictEqual(
                await accept('rmd', content, label, languageServer(label)),
                expected,
            );
        });
    }

    for (const [code, label, expected] of [
        ['is.t<cursor>', 'is.test', 'is.test'],
        // The default range includes the sign of a decimal number.
        ['x[["-1.2<cursor>"]]', '-1.2kg', 'x[["-1.2kg"]]'],
    ]) {
        test(`session completion in R Markdown: ${code}`, async () => {
            const workspaceData = {
                search: [],
                loaded_namespaces: [],
                globalenv: {
                    'is.test': {
                        class: ['function'],
                        type: 'closure',
                        length: 1,
                        str: 'function (x)',
                    },
                    x: {
                        class: ['data.frame'],
                        type: 'list',
                        length: 1,
                        str: '',
                        names: ['-1.2kg'],
                    },
                },
            };
            sandbox.stub(session, 'sessionForDocument').returns({
                workspaceData,
            } as unknown as session.Session);
            assert.strictEqual(
                await accept(
                    'rmd',
                    `\`\`\`{r}\n${code}\n\`\`\``,
                    label,
                    new LiveCompletionItemProvider(),
                ),
                expected,
            );
        });
    }

    for (const [header, expected] of [
        ['```{r, fig.wi<cursor>}', '```{r, fig.width=}'],
        ['```{r fig.<cursor>}', '```{r fig.width=}'],
        ['```{r}\n#| fig.wi<cursor>', '#| fig.width='],
    ]) {
        test(`chunk option completion in R Markdown: ${JSON.stringify(header)}`, async () => {
            assert.strictEqual(
                await accept(
                    'rmd',
                    `${header}\nx\n\`\`\``,
                    'fig.width',
                    new RMarkdownCompletionItemProvider(),
                ),
                expected,
            );
        });
    }

    test('requests do not share chunk option ranges', async () => {
        const provider = new RMarkdownCompletionItemProvider();
        const [first, second] = [
            await open('rmd', '```{r, fig.wi<cursor>}\n```'),
            await open('rmd', '```{r, <cursor>}\n```'),
        ];
        const items = provider.provideCompletionItems(first.document, first.position);
        const others = provider.provideCompletionItems(second.document, second.position);
        assert.ok(items?.every((item) => item.range));
        assert.ok(others?.every((item) => item.range === undefined));
    });

    test('the replacing range covers the whole name', async () => {
        const { document, position } = await open('rmd', '```{r}\nis.n<cursor>umeric(x)\n```');
        const item = new vscode.CompletionItem('is.null');
        await complete(document, position, [item]);
        assert.deepStrictEqual(item.range, {
            inserting: new vscode.Range(1, 0, 1, 4),
            replacing: new vscode.Range(1, 0, 1, 10),
        });
    });

    test('covers incomplete lists when parameter hints are disabled', async () => {
        const { document, position } = await open('rmd', '```{r}\nis.n<cursor>\n```');
        sandbox
            .stub(vscode.workspace, 'getConfiguration')
            .callThrough()
            .withArgs('editor', document)
            .returns({ get: () => false } as unknown as vscode.WorkspaceConfiguration);
        const item = new vscode.CompletionItem('is.na');
        await complete(document, position, new vscode.CompletionList([item], true));
        assert.deepStrictEqual(item.range, {
            inserting: new vscode.Range(1, 0, 1, 4),
            replacing: new vscode.Range(1, 0, 1, 4),
        });
    });

    test('keeps the range from the language server', async () => {
        const { document, position } = await open('rmd', '```{r}\nis.n<cursor>\n```');
        const item = new vscode.CompletionItem('is.na');
        const range = new vscode.Range(1, 3, 1, 4);
        item.range = range;
        await complete(document, position, [item]);
        assert.strictEqual(item.range, range);
    });

    test('uses the document as it was when the completion was requested', async () => {
        const { document, position } = await open('rmd', '```{r}\nis.n<cursor>\n```');
        const item = new vscode.CompletionItem('is.na');
        await complete(document, position, async () => {
            const edit = new vscode.WorkspaceEdit();
            edit.insert(document.uri, new vscode.Position(1, 0), 'x <- ');
            assert.ok(await vscode.workspace.applyEdit(edit));
            return [item];
        });
        assert.deepStrictEqual(item.range, {
            inserting: new vscode.Range(1, 0, 1, 4),
            replacing: new vscode.Range(1, 0, 1, 4),
        });
    });

    test('leaves R files to their own word pattern', async () => {
        const { document, position } = await open('r', 'is.n<cursor>');
        const item = new vscode.CompletionItem('is.na');
        await complete(document, position, [item]);
        assert.strictEqual(item.range, undefined);
        assert.strictEqual(
            await accept('r', 'is.n<cursor>', 'is.na', languageServer('is.na')),
            'is.na',
        );
    });

    async function complete(
        document: vscode.TextDocument,
        position: vscode.Position,
        result:
            | vscode.CompletionItem[]
            | vscode.CompletionList
            | (() => Promise<vscode.CompletionItem[]>),
    ): Promise<void> {
        const cancellation = new vscode.CancellationTokenSource();
        try {
            await completionMiddleware.provideCompletionItem!(
                document,
                position,
                {
                    triggerKind: vscode.CompletionTriggerKind.Invoke,
                    triggerCharacter: undefined,
                },
                cancellation.token,
                typeof result === 'function' ? result : () => result,
            );
        } finally {
            cancellation.dispose();
        }
    }
});
