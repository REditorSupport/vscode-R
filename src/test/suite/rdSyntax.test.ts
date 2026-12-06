import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

interface SyntaxToken {
    /** Token text. */
    c: string;
    /** Space-separated TextMate scopes. */
    t: string;
}

/** Returns the scopes at the first occurrence of `text` in `line`. */
type ScopesAt = (line: string, text: string) => string[];

// Tokenize an Rd file with the grammars VS Code has loaded, as VS Code's own
// colorizer tests do. This includes the R grammar from REditorSupport.r-syntax.
// Each call also cycles through the built-in color themes, so each test makes one.
async function tokenizeRd(lines: string[]): Promise<ScopesAt> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-r-rd-'));
    const file = path.join(dir, 'example.Rd');
    let tokens: SyntaxToken[];
    try {
        fs.writeFileSync(file, lines.join('\n'));
        tokens = await vscode.commands.executeCommand<SyntaxToken[]>(
            '_workbench.captureSyntaxTokens',
            vscode.Uri.file(file),
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }

    // Tokens never span lines and empty tokens are dropped, so map them back.
    const lineTokens = lines.map(
        () => [] as { column: number; length: number; scopes: string[] }[],
    );
    let row = 0;
    let column = 0;
    for (const token of tokens) {
        while (row < lines.length && column === lines[row].length) {
            row++;
            column = 0;
        }
        assert.strictEqual(lines[row]?.substring(column, column + token.c.length), token.c);
        lineTokens[row].push({ column, length: token.c.length, scopes: token.t.split(' ') });
        column += token.c.length;
    }

    return (line, text) => {
        const row = lines.indexOf(line);
        assert.ok(row >= 0, `No line ${JSON.stringify(line)}`);
        const index = line.indexOf(text);
        assert.ok(index >= 0, `No ${JSON.stringify(text)} in ${JSON.stringify(line)}`);
        const token = lineTokens[row].find((t) => t.column <= index && index < t.column + t.length);
        assert.ok(token, `No token at ${JSON.stringify(text)} in ${JSON.stringify(line)}`);
        return token.scopes;
    };
}

function isRdComment(scopes: string[]): boolean {
    return scopes.includes('comment.line.percentage.rd');
}

function assertComment(scopesAt: ScopesAt, line: string, text: string): void {
    assert.ok(isRdComment(scopesAt(line, text)), `${JSON.stringify(text)} should be an Rd comment`);
}

function assertNotComment(scopesAt: ScopesAt, line: string, text: string): void {
    assert.ok(
        !isRdComment(scopesAt(line, text)),
        `${JSON.stringify(text)} should not be an Rd comment`,
    );
}

// The section after the R code must not be swallowed by an R string or call.
function assertSection(scopesAt: ScopesAt, line: string, name: string): void {
    const scopes = scopesAt(line, name);
    assert.ok(scopes.includes('keyword.other.section.rd'), `\\${name} should be a section`);
    assert.ok(!scopes.includes('source.r.embedded'), `\\${name} should not be inside R code`);
}

suite('Rd syntax highlighting', () => {
    test('a comment in \\usage does not open an R string', async () => {
        const comment = '% bad due to "opened quote';
        const scopesAt = await tokenizeRd([
            '\\usage{',
            comment,
            'foo(x)',
            '}',
            '\\value{Foo bar.}',
            '',
        ]);
        assertComment(scopesAt, comment, 'opened quote');
        assertSection(scopesAt, '\\value{Foo bar.}', 'value');
    });

    test('comments inside a call and \\dontrun in \\examples', async () => {
        const inCall = "c(1, % caller's input";
        const inDontrun = "% don't run this";
        const scopesAt = await tokenizeRd([
            '\\examples{',
            inCall,
            '  2)',
            '\\dontrun{',
            inDontrun,
            'f()',
            '}',
            '}',
            '\\seealso{Other examples}',
            '',
        ]);
        assertComment(scopesAt, inCall, "caller's input");
        assertComment(scopesAt, inDontrun, "don't");
        assertSection(scopesAt, '\\seealso{Other examples}', 'seealso');
    });

    test('% after an even number of backslashes starts a comment', async () => {
        const two = "inc <- \\\\% don't show this note";
        const one = 'lhs \\%in\\% rhs';
        const three = 'odd <- \\\\\\%% "three backslashes';
        const four = 'even <- \\\\\\\\% "four backslashes';
        const halfEscaped = 'half <- lhs \\%in% "escaped, then a comment';
        const scopesAt = await tokenizeRd([
            '\\examples{',
            two,
            '(x) x + 1L',
            one,
            three,
            four,
            halfEscaped,
            '}',
            '\\seealso{Other examples}',
            '',
        ]);
        assertComment(scopesAt, two, "don't");
        assertNotComment(scopesAt, one, 'in');
        assertNotComment(scopesAt, one, 'rhs');
        assertNotComment(scopesAt, three, '%'); // the escaped one
        assertComment(scopesAt, three, 'three');
        assertComment(scopesAt, four, 'four');
        assertNotComment(scopesAt, halfEscaped, 'in');
        assertComment(scopesAt, halfEscaped, 'escaped');
        assertSection(scopesAt, '\\seealso{Other examples}', 'seealso');
    });

    test('% inside R comments, raw strings and strings', async () => {
        const rComment = "x <- 1 # it's 50% done";
        const rawString = 'y <- r"(50% done)"';
        const singleRawString = "w <- R'-[50% done]-'";
        // tools::parse_Rd() reads these % as comments too, but \dontrun{} is
        // verbatim, so it ignores the quotes and the next section is fine. In
        // the grammar, a comment would hide the closing quote and leave the R
        // string open, so % inside a string is left alone.
        const string = 'z <- "50% done"';
        const singleString = "z2 <- '50% done'";
        const scopesAt = await tokenizeRd([
            '\\examples{',
            rComment,
            rawString,
            singleRawString,
            '\\dontrun{',
            string,
            singleString,
            '}',
            '}',
            '\\seealso{Other examples}',
            '',
        ]);
        assert.ok(scopesAt(rComment, '% done').includes('comment.line.number-sign.r'));
        assertNotComment(scopesAt, rComment, '% done');
        assertNotComment(scopesAt, rawString, '% done');
        assertNotComment(scopesAt, singleRawString, '% done');
        assertNotComment(scopesAt, string, '% done');
        assertNotComment(scopesAt, singleString, '% done');
        assertSection(scopesAt, '\\seealso{Other examples}', 'seealso');
    });

    // In Rd, two backslashes stand for one R backslash. A quote after 2, 6, 10, ...
    // backslashes is therefore escaped, although the R grammar alone would end
    // the string there. After 4, 8, ... backslashes it does end the string.
    test('an Rd-escaped quote does not end the R string', async () => {
        const lines = [
            'quote_char <- "\\\\"" # 100% of fields use the same delimiter (")',
            "apostrophe <- '\\\\'' # it's 100% the same (')",
            'six <- "\\\\\\\\\\\\"" # 100% (")',
            'four <- c("\\\\\\\\", "z") # 100% (")',
        ];
        const scopesAt = await tokenizeRd(['\\examples{', ...lines, '}', '\\value{An answer}', '']);
        for (const line of lines) {
            assert.ok(
                scopesAt(line, '%').includes('comment.line.number-sign.r'),
                `"%" should be in an R comment in ${line}`,
            );
        }
        assertSection(scopesAt, '\\value{An answer}', 'value');
    });

    // \dontrun{} is verbatim in tools::parse_Rd(), so its matching brace ends
    // it whatever the quotes inside: an R string with an Rd-escaped quote, or
    // text that isn't R, such as a Windows command. With R code between the
    // closing braces, this catches both a string that stays open and an
    // \examples that ends one brace too early.
    for (const body of ['dir "C:\\\\"', 'read.csv(f, quote = "\\\\"")', "echo Don't"]) {
        test(`\\dontrun ends at its brace after ${body}`, async () => {
            const scopesAt = await tokenizeRd([
                '\\examples{',
                '\\dontrun{',
                body,
                '}',
                'x <- 1',
                '}',
                '\\seealso{\\code{\\link{list.files}}}',
                '',
            ]);
            assert.ok(
                scopesAt('x <- 1', '<-').includes('keyword.operator.assignment.r'),
                '"<-" should be R code',
            );
            assertSection(scopesAt, '\\seealso{\\code{\\link{list.files}}}', 'seealso');
        });
    }

    // The matching brace ends \dontrun{}, also after an R comment and inside an
    // R block. Escaped braces stay inside it and braces in it pair up, as in
    // tools::parse_Rd(). Rd-escaped quotes are handled there as in other R code.
    test('the matching brace ends \\dontrun', async () => {
        const quote = '  sep <- "\\\\"" # one quote';
        const afterComment = '\\dontrun{f() # note }';
        const inBlock = '  \\dontrun{copy "C:\\\\" "D:\\\\"}';
        const scopesAt = await tokenizeRd([
            '\\examples{',
            '\\dontrun{',
            'echo \\}',
            '}',
            '\\dontrun{',
            'echo \\{',
            '}',
            '\\dontrun{',
            'if (interactive()) {',
            quote,
            '}',
            '}',
            afterComment,
            'if (.Platform$OS.type == "windows") {',
            inBlock,
            '  \\dontrun{cd D:\\\\}',
            '}',
            'x <- 1',
            '}',
            '\\seealso{\\code{\\link{list.files}}}',
            '',
        ]);
        assert.ok(
            scopesAt('\\dontrun{', '{').includes('punctuation.section.block.begin.bracket.curly.r'),
            '"{" should start \\dontrun',
        );
        assert.ok(
            scopesAt('if (interactive()) {', '{').includes(
                'punctuation.section.block.begin.bracket.curly.r',
            ),
            '"{" should start an R block',
        );
        assert.ok(
            scopesAt('echo \\}', '\\}').includes('constant.character.escape.rd'),
            '"\\}" should be an Rd escape',
        );
        assert.ok(
            scopesAt(quote, '#').includes('comment.line.number-sign.r'),
            `"#" should start an R comment in ${quote}`,
        );
        for (const line of ['}', afterComment, inBlock]) {
            const scopes = scopesAt(line, '}');
            assert.ok(
                !scopes.some((s) => s.startsWith('string.') || s.startsWith('comment.')),
                `"}" in ${line} should not be in a string or comment`,
            );
            assert.ok(
                scopes.includes('punctuation.section.block.end.bracket.curly.r'),
                `"}" in ${line} should end \\dontrun`,
            );
        }
        assert.ok(
            scopesAt('x <- 1', '<-').includes('keyword.operator.assignment.r'),
            '"<-" should be R code',
        );
        assertSection(scopesAt, '\\seealso{\\code{\\link{list.files}}}', 'seealso');
    });

    // tools::parse_Rd() drops the rest of a line that starts with #endif, so
    // braces there don't count, as in these platform-specific examples.
    test('braces after #endif do not end \\dontrun', async () => {
        const close = '#endif # }}}';
        const open = '#endif /* { */';
        const scopesAt = await tokenizeRd([
            '\\examples{',
            '\\dontrun{',
            '#ifdef unix % {{{',
            'system("pwd")',
            close,
            '}',
            '\\dontrun{',
            'if (interactive()) {',
            '#ifdef windows',
            'shell("cd")',
            open,
            '}',
            '}',
            'x <- 1',
            '}',
            '\\seealso{\\code{\\link{list.files}}}',
            '',
        ]);
        for (const [line, brace] of [
            [close, '}'],
            [open, '{'],
        ]) {
            assert.ok(
                scopesAt(line, brace).includes('comment.line.number-sign.r'),
                `"${brace}" in ${line} should be in an R comment`,
            );
        }
        assert.ok(
            scopesAt('x <- 1', '<-').includes('keyword.operator.assignment.r'),
            '"<-" should be R code',
        );
        assertSection(scopesAt, '\\seealso{\\code{\\link{list.files}}}', 'seealso');
    });
});
