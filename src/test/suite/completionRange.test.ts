import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { LiveCompletionItemProvider } from '../../completions';
import { RMarkdownCompletionItemProvider } from '../../rmarkdown';
import * as session from '../../session';

suite('Completion ranges for names with dots', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
        const value = { class: ['numeric'], type: 'double', length: 1, str: 'num 1' };
        sandbox.stub(session, 'sessionForDocument').returns({
            workspaceData: {
                search: [],
                loaded_namespaces: [],
                globalenv: {
                    'is.test': value,
                    'my.long.name': value,
                    '.hidden': value,
                    no_dots: value,
                    x: {
                        class: ['data.frame'],
                        type: 'list',
                        length: 2,
                        str: '',
                        names: ['col.name', '-1.2kg'],
                    },
                },
            },
        } as unknown as session.Session);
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

    async function sessionItem(language: string, content: string, label: string) {
        const { document, position } = await open(language, content);
        const cancellation = new vscode.CancellationTokenSource();
        try {
            const items = await new LiveCompletionItemProvider().provideCompletionItems(
                document,
                position,
                cancellation.token,
                { triggerKind: vscode.CompletionTriggerKind.Invoke, triggerCharacter: undefined },
            );
            return items.find((item) => item.label === label);
        } finally {
            cancellation.dispose();
        }
    }

    for (const [code, label, expected] of [
        ['is.<cursor>', 'is.test', 'is.test'],
        ['is.t<cursor>', 'is.test', 'is.test'],
        ['my.long.n<cursor>', 'my.long.name', 'my.long.name'],
        ['.hid<cursor>', '.hidden', '.hidden'],
        ['x[["col.n<cursor>"]]', 'col.name', 'x[["col.name"]]'],
        // Names without dots, and completions that match after a dot.
        ['no_d<cursor>', 'no_dots', 'no_dots'],
        ['test<cursor>', 'is.test', 'is.test'],
        // The name ends at operators.
        ['!is.t<cursor>', 'is.test', '!is.test'],
        ['x-is.t<cursor>', 'is.test', 'x-is.test'],
        ['x%in%is.t<cursor>', 'is.test', 'x%in%is.test'],
        ['?is.t<cursor>', 'is.test', '?is.test'],
        // The default range includes the sign of a decimal number.
        ['x[["-1.2<cursor>"]]', '-1.2kg', 'x[["-1.2kg"]]'],
        // Inserting keeps the text after the cursor.
        ['is.t<cursor>wo', 'is.test', 'is.testwo'],
    ]) {
        test(`session completion in R Markdown: ${code}`, async () => {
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

    test('the replacing range covers the whole name', async () => {
        const item = await sessionItem('rmd', '```{r}\nis.t<cursor>wo(x)\n```', 'is.test');
        assert.deepStrictEqual(item?.range, {
            inserting: new vscode.Range(1, 0, 1, 4),
            replacing: new vscode.Range(1, 0, 1, 6),
        });
    });

    test('leaves R files to their own word pattern', async () => {
        const item = await sessionItem('r', 'is.t<cursor>', 'is.test');
        assert.ok(item);
        assert.strictEqual(item.range, undefined);
        assert.strictEqual(
            await accept('r', 'is.t<cursor>', 'is.test', new LiveCompletionItemProvider()),
            'is.test',
        );
    });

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
});
