import * as assert from 'assert';
import * as vscode from 'vscode';
import { acknowledgeEditorSelection, waitForEditorState } from '../common/editorState';

suite('R reindent commands', () => {
    let editor: vscode.TextEditor | undefined;

    async function openEditor(
        lines: string[],
        options: vscode.TextEditorOptions = { tabSize: 2, indentSize: 2, insertSpaces: true },
        language = 'r',
    ): Promise<vscode.TextEditor> {
        const document = await vscode.workspace.openTextDocument({
            language,
            content: lines.join('\n'),
        });
        const openedEditor = await vscode.window.showTextDocument(document);
        editor = openedEditor;
        openedEditor.options = options;
        await waitForEditorState(
            () =>
                openedEditor.options.tabSize === options.tabSize &&
                openedEditor.options.indentSize === options.indentSize &&
                openedEditor.options.insertSpaces === options.insertSpaces,
            'Timed out setting reindent test editor options',
        );
        return openedEditor;
    }

    async function reindent(
        editor: vscode.TextEditor,
        expected: string[],
        command = 'r.reindentLines',
    ): Promise<void> {
        const document = editor.document;
        const version = document.version;
        await vscode.commands.executeCommand(command);
        await waitForEditorState(
            () => document.version > version,
            `The ${command} command did not change the R document`,
        );
        const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
        assert.strictEqual(document.getText(), expected.join(eol));
    }

    suiteSetup(() => {
        assert.strictEqual(vscode.workspace.getConfiguration('r').get('lsp.enabled'), false);
    });

    teardown(async () => {
        if (editor && editor === vscode.window.activeTextEditor) {
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        }
        editor = undefined;
    });

    test('reindents the reported loop and preserves other whitespace', async () => {
        const input = ['for(i in 1:2) {', 'print( i )   ', '}'];
        await reindent(await openEditor(input), ['for(i in 1:2) {', '  print( i )   ', '}']);
    });

    test('uses surrounding R code to reindent only selected lines', async () => {
        const input = ['for (i in 1:2) {', '  value <- i', 'print(value)', '    }'];
        const editor = await openEditor(input);
        await acknowledgeEditorSelection(editor, new vscode.Selection(2, 0, 3, 0));
        await reindent(
            editor,
            ['for (i in 1:2) {', '  value <- i', '  print(value)', '    }'],
            'r.reindentSelectedLines',
        );
    });

    test('honors the editor setting to indent with tabs', async () => {
        const editor = await openEditor(['f <- function(x) {', 'f(x)', '}'], {
            tabSize: 4,
            indentSize: 4,
            insertSpaces: false,
        });
        await reindent(editor, ['f <- function(x) {', '\tf(x)', '}']);
    });

    test('handles nested blocks, calls, subscripts and pipe continuations', async () => {
        await reindent(
            await openEditor([
                'if (ok) { # }',
                'x <- f(',
                'values[[',
                '"name{",',
                '2',
                ']]',
                ')',
                '} else {',
                '`{ # name` <- data |>',
                'head() |> # comment',
                'names()',
                '  other <- data %>%',
                '    head()',
                'print(other)',
                '}',
            ]),
            [
                'if (ok) { # }',
                '  x <- f(',
                '    values[[',
                '      "name{",',
                '      2',
                '    ]]',
                '  )',
                '} else {',
                '  `{ # name` <- data |>',
                '    head() |> # comment',
                '    names()',
                '  other <- data %>%',
                '    head()',
                '  print(other)',
                '}',
            ],
        );
    });

    test('keeps a single continuation level across a multiline pipe stage and comments', async () => {
        const editor = await openEditor([
            'x |> ',
            'f(',
            'value,',
            'other',
            ') |> # continue',
            '# explanation',
            'g()',
            'after()',
        ]);
        const expected = [
            'x |> ',
            '  f(',
            '    value,',
            '    other',
            '  ) |> # continue',
            '  # explanation',
            '  g()',
            'after()',
        ];
        await reindent(editor, expected);
        const version = editor.document.version;
        await vscode.commands.executeCommand('r.reindentLines');
        assert.strictEqual(editor.document.version, version);
    });

    test('aligns a control body with a multiline header', async () => {
        await reindent(await openEditor(['for (i in', '1:2)', '{', 'print(i)', '}', 'after()']), [
            'for (i in',
            '  1:2)',
            '{',
            '  print(i)',
            '}',
            'after()',
        ]);
    });

    test('aligns standalone else branches with their nearest unmatched if', async () => {
        const source = [
            '{',
            'if (outer)',
            'if',
            '(inner)',
            'first()',
            'else',
            'second()',
            'else',
            'third()',
            '}',
        ];
        const expected = [
            '{',
            '  if (outer)',
            '    if',
            '    (inner)',
            '      first()',
            '    else',
            '      second()',
            '  else',
            '    third()',
            '}',
        ];
        await reindent(await openEditor(source), expected);
    });

    test('preserves CRLF and the contents of raw multiline strings', async () => {
        const editor = await openEditor([
            'if (ok) {',
            'x <- r"--{',
            '    literal whitespace',
            'literal { # }',
            '  }--"',
            'print(x)',
            '}',
        ]);
        assert.ok(await editor.edit((edit) => edit.setEndOfLine(vscode.EndOfLine.CRLF)));
        await waitForEditorState(
            () => editor.document.eol === vscode.EndOfLine.CRLF,
            'Timed out converting the fixture to CRLF',
        );
        await reindent(editor, [
            'if (ok) {',
            '  x <- r"--{',
            '    literal whitespace',
            'literal { # }',
            '  }--"',
            '  print(x)',
            '}',
        ]);
        assert.strictEqual(editor.document.eol, vscode.EndOfLine.CRLF);
    });

    test('leaves non-R files alone', async () => {
        const editor = await openEditor(['if (ok) {', 'print(x)', '}'], undefined, 'plaintext');
        const original = editor.document.getText();
        await vscode.commands.executeCommand('r.reindentLines');
        assert.strictEqual(editor.document.getText(), original);
    });
});
