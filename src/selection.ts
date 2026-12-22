'use strict';

import { commands, Position, Range, TextEditor, window, workspace } from 'vscode';

import { LineCache, readAsR } from './lineCache';

export function getWordOrSelection(): string | undefined {
    const textEditor = window.activeTextEditor;
    if (!textEditor) {
        return;
    }
    const selection = textEditor.selection;
    const currentDocument = textEditor.document;
    let text: string;
    if (
        selection.start.line === selection.end.line &&
        selection.start.character === selection.end.character
    ) {
        const wordRange = currentDocument.getWordRangeAtPosition(selection.start);
        if (!wordRange) {
            return undefined;
        }
        text = currentDocument.getText(wordRange);
    } else {
        text = currentDocument.getText(textEditor.selection);
    }

    return text;
}

export function surroundSelection(text: string, rFunctionName: string[]): string {
    if (rFunctionName && rFunctionName.length) {
        let rFunctionCall = '';
        for (const feature of rFunctionName) {
            rFunctionCall += `${feature}(`;
        }
        text = rFunctionCall + text.trim() + ')'.repeat(rFunctionName.length);
    }

    return text;
}

export interface RSelection {
    linesDownToMoveCursor: number;
    selectedText: string;
    startLine: number;
    endLine: number;
    range: Range;
}

export function getSelection(): RSelection | undefined {
    const textEditor = window.activeTextEditor;
    if (!textEditor) {
        return;
    }

    const currentDocument = textEditor.document;
    const { start, end } = textEditor.selection;
    const selection = {
        linesDownToMoveCursor: 0,
        selectedText: '',
        startLine: start.line,
        endLine: end.line,
        range: new Range(start, end),
    };

    if (selection.range.isEmpty) {
        const { startLine, endLine } = extendSelection(
            start.line,
            (x) => currentDocument.lineAt(x).text,
            currentDocument.lineCount,
        );
        const charactersOnLine = textEditor.document.lineAt(endLine).text.length;
        const newStart = new Position(startLine, 0);
        const newEnd = new Position(endLine, charactersOnLine);
        selection.linesDownToMoveCursor = endLine + 1 - start.line;
        selection.range = new Range(newStart, newEnd);
    }

    let selectedText = currentDocument.getText(selection.range).trim();

    if (workspace.getConfiguration('r').get<boolean>('removeLeadingComments')) {
        selectedText = removeLeadingComments(selectedText);
    }

    selection.selectedText = selectedText;

    return selection;
}

/** Advance only the original editor after the submission has been accepted. */
export async function moveAfterSelection(editor: TextEditor, selection: RSelection): Promise<void> {
    if (window.activeTextEditor !== editor || selection.linesDownToMoveCursor <= 0) {
        return;
    }
    const lineCount = editor.document.lineCount;
    if (selection.linesDownToMoveCursor + editor.selection.end.line === lineCount) {
        const last = editor.document.lineAt(lineCount - 1).range.end;
        await editor.edit((edit) => edit.insert(last, '\n'));
    }
    await commands.executeCommand('cursorMove', {
        to: 'down',
        value: selection.linesDownToMoveCursor,
    });
    await commands.executeCommand('cursorMove', { to: 'wrappedLineFirstNonWhitespaceCharacter' });
}

/**
 * Like vscode's Position class, but allows negative values.
 */
class PositionNeg {
    public line: number;
    public character: number;
    public constructor(line: number, character: number) {
        this.line = line;
        this.character = character;
    }
}

function doBracketsMatch(a: string, b: string): boolean {
    const matches = new Map(
        Object.entries({ '(': ')', '[': ']', '{': '}', ')': '(', ']': '[', '}': '{' }),
    );
    return matches.get(a) === b;
}

function isBracket(c: string, lookingForward: boolean) {
    if (lookingForward) {
        return c === '(' || c === '[' || c === '{';
    }

    return c === ')' || c === ']' || c === '}';
}

function isQuote(c: string) {
    return c === '"' || c === "'" || c === '`';
}

/**
 * From a given position, return the 'next' character, its position in the document,
 * whether it is start/end of a code line (possibly broken over multiple text lines), and whether it is the
 * start/end of the file. Considers the start and end of each line to be special distinct characters.
 * @param p The starting position.
 * @param lookingForward true if the 'next' character is toward the end of the document, false if toward the start.
 * @param getLine A function that returns the string at the given line of the document.
 * @param getEndsInOperator A function that returns whether the given line ends in an operator.
 * @param lineCount The number of lines in the document.
 */
function getNextChar(
    p: PositionNeg,
    lookingForward: boolean,
    getLine: (x: number) => string,
    getEndsInOperator: (y: number) => boolean,
    lineCount: number,
) {
    const s = getLine(p.line);
    let nextPos: PositionNeg;
    let isEndOfCodeLine = false;
    let isEndOfFile = false;
    if (lookingForward) {
        if (p.character !== s.length) {
            nextPos = new PositionNeg(p.line, p.character + 1);
        } else if (p.line < lineCount - 1) {
            nextPos = new PositionNeg(p.line + 1, -1);
        } else {
            // At end of document. Return same character.
            isEndOfFile = true;
            nextPos = new PositionNeg(p.line, p.character);
        }
        const nextLine: string = getLine(nextPos.line);
        if (nextPos.character === nextLine.length) {
            if (nextPos.line === lineCount - 1 || !getEndsInOperator(nextPos.line)) {
                isEndOfCodeLine = true;
            }
        }
    } else {
        if (p.character !== -1) {
            nextPos = new PositionNeg(p.line, p.character - 1);
        } else if (p.line > 0) {
            nextPos = new PositionNeg(p.line - 1, getLine(p.line - 1).length - 1);
        } else {
            // At start of document. Return same character.
            isEndOfFile = true;
            nextPos = new PositionNeg(p.line, p.character);
        }
        if (nextPos.character === -1) {
            if (nextPos.line <= 0 || !getEndsInOperator(nextPos.line - 1)) {
                isEndOfCodeLine = true;
            }
        }
    }
    const nextChar = getLine(nextPos.line)[nextPos.character];

    return { nextChar, nextPos, isEndOfCodeLine, isEndOfFile };
}

interface Selected {
    startLine: number;
    endLine: number;
    aborted: boolean;
    joinedAbove: number[];
}

/**
 * Given a line number, determines the first and last lines of the file required to make a complete
 * line of code, as extendByBrackets() below does, but lets a `{` that opens a block end its line.
 * @param line The line of the document at which to start.
 * @param getLine A function that returns the string at the given line of the document.
 * @param lineCount The number of lines in the document.
 */
export function extendSelection(
    line: number,
    getLine: (line: number) => string,
    lineCount: number,
): {
    startLine: number;
    endLine: number;
} {
    const lc = new LineCache(getLine, lineCount);
    const first = extendByBrackets(line, lc, lineCount);
    // A `#` in a string, as in `test_that("works (#123)", {`, can make a line look like it ends in
    // an operator and a comment, which joins the first statement of the block to the whole call
    // (#2049). Only when the first pass joined a line ending in `{` that way is anything read as R.
    const braces = first.joinedAbove.filter((l) => lc.getLineFromCache(l).endsWith('{'));
    const { startLine, endLine, aborted } =
        braces.length > 0 ? extendAsR(line, getLine, lineCount, lc, first, braces) : first;
    return aborted ? { startLine: line, endLine: line } : { startLine, endLine };
}

/**
 * If R ends one of the given lines at its `{`, selects again with the brackets and line ends that R
 * sees, so that nothing in a string or comment counts. Otherwise returns the first selection.
 * @param line The line of the document at which to start.
 * @param getLine A function that returns the string at the given line of the document.
 * @param lineCount The number of lines in the document.
 * @param lc The lines as the first pass read them.
 * @param first What the first pass found.
 * @param braces The lines ending in `{` that the first pass joined to the next.
 */
function extendAsR(
    line: number,
    getLine: (line: number) => string,
    lineCount: number,
    lc: LineCache,
    first: Selected,
    braces: number[],
): Selected {
    let start = first.startLine;
    // Where the first pass gave up is not where the statement ends, so read on from the cursor.
    let end = first.aborted ? line : first.endLine;
    let read = readAsR(getLine, start, end);
    // If the first pass finished, its lines must end outside a string, or they are not trusted, as
    // when a string above is still being typed.
    const trusted = first.aborted || read.sure === read.lines.length;
    if (!trusted || braces.every((l) => read.lines[l - start].continues)) {
        return first;
    }
    for (;;) {
        const { lines, sure } = read;
        const asR = new LineCache(getLine, lineCount);
        lines.forEach(({ brackets, continues }, i) => {
            if (i < sure) {
                asR.lineCache.set(start + i, brackets);
                asR.endsInOperatorCache.set(start + i, continues);
            } else if (asR.getEndsInOperatorFromCache(start + i) && !continues) {
                asR.endsInOperatorCache.set(start + i, false);
            }
        });
        const found = extendByBrackets(line, asR, lineCount);
        let next = found.endLine;
        if (next === end) {
            // An `else` on the next line with code still belongs to the statement.
            do {
                next++;
            } while (next < lineCount && lc.getLineFromCache(next) === '');
            if (next === lineCount || !/^\s*else\b/.test(lc.getLineFromCache(next))) {
                next = end;
            }
        }
        if (found.startLine >= start && next <= end) {
            return found;
        }
        start = Math.min(start, found.startLine);
        // From inside a string, read to its end before going any further.
        const inString = sure < lines.length;
        do {
            end = inString && end < next ? end + 1 : Math.max(end, next);
            read = readAsR(getLine, start, end);
        } while (inString && end < next && read.sure < read.lines.length);
    }
}

/**
 * Given a line number, gets the text of that line and determines the first and last lines of the
 * file required to make a complete line of code, by matching brackets and extending over
 * broken lines (single lines of code split into multiple text lines, joined by operators).
 *
 * The algorithm:
 * From the start of the given line, proceed forward looking for the end of the code line.
 * If a bracket is encountered, look for the match of that bracket (possibly changing direction to do so),
 * from the farthest point reached in that direction.
 * Once the bracket is found, proceed in the same direction looking for the completion of the code line.
 * Once the end of the code line has been matched, proceed in the other direction.
 * Repeat until all encountered brackets are matched, and the completions of the code lines have been reached in
 * both directions. The lines of the completions are the lines returned.
 *
 * Example:
 * Let's say we have the following R code file:
 *
 *     library(magrittr) # For %>%    Line 1
 *     list(x = 1,       #            Line 2
 *          y = 2) %>%   #            Line 3
 *         print()       #            Line 4
 *
 * Let's say the cursor is on Line 3. We proceed forward until we hit the ')'. We look for the match, which
 * means looking backwards from the end of Line 2. We find the match, '(', on Line 2. We continue along
 * Line 2 until we reach the start of the line. The previous line, Line 1, does not end in an operator,
 * so we have reached the completion of the code line. Now, we proceed forward again from the farthest point reached
 * in the other direction: the ')' on Line 3. We encounter the end of the TEXT line, but it ends in an operator '%>%',
 * so it is not the end of the CODE line. Therefore, we continue onto Line 4. We encounter a '(' on Line 4, and continue
 * forward to find its match, which is the next character. Then we're at the end of Line 4, which doesn't
 * end in an operator. Now we've found the completions in both directions, so we're finished. The farthest lines
 * reached were Line 2 and Line 4, so those are the values returned.
 * @param line The line of the document at which to start.
 * @param lc The lines of the document, and whether each ends in an operator.
 * @param lineCount The number of lines in the document.
 * @returns The lines found, whether it gave up because brackets did not match, and the lines
 * above the given one that it joined to the next only because they end in an operator.
 */
function extendByBrackets(
    line: number,
    lc: LineCache,
    lineCount: number,
): Selected {
    const getLineFromCache = (x: number) => lc.getLineFromCache(x);
    const getEndsInOperatorFromCache = (x: number) => lc.getEndsInOperatorFromCache(x);
    let lookingForward = true;
    /* poss[1] is the farthest point reached looking forward from line,
     and poss[0] is the farthest point reached looking backward from line. */
    const poss = { 0: new PositionNeg(line, 0), 1: new PositionNeg(line, -1) };
    const flagsFinish = { 0: false, 1: false }; // 1 represents looking forward, 0 represents looking back.
    let flagAbort = false;
    const unmatched = { 0: [] as string[], 1: [] as string[] };
    let quoteChar = '';
    const joinedAbove: number[] = [];
    while (!flagAbort && !(flagsFinish[0] && flagsFinish[1])) {
        const { nextChar, nextPos, isEndOfCodeLine, isEndOfFile } = getNextChar(
            poss[lookingForward ? 1 : 0],
            lookingForward,
            getLineFromCache,
            getEndsInOperatorFromCache,
            lineCount,
        );
        poss[lookingForward ? 1 : 0] = nextPos;
        if (
            !lookingForward &&
            nextPos.character === -1 &&
            !isEndOfCodeLine &&
            !unmatched[0].length
        ) {
            // Going on to the line above with no bracket to match: that line ends in an operator.
            joinedAbove.push(nextPos.line - 1);
        }
        if (quoteChar === '') {
            if (isQuote(nextChar)) {
                quoteChar = nextChar;
            } else {
                if (isBracket(nextChar, lookingForward)) {
                    unmatched[lookingForward ? 1 : 0].push(nextChar);
                } else if (isBracket(nextChar, !lookingForward)) {
                    if (unmatched[lookingForward ? 1 : 0].length === 0) {
                        lookingForward = !lookingForward;
                        unmatched[lookingForward ? 1 : 0].push(nextChar);
                        flagsFinish[lookingForward ? 1 : 0] = false;
                    } else if (
                        !doBracketsMatch(nextChar, unmatched[lookingForward ? 1 : 0].pop() ?? '')
                    ) {
                        flagAbort = true;
                    }
                }
            }
        } else {
            if (nextChar === quoteChar) {
                const text = getLineFromCache(nextPos.line);
                let backslashes = 0;
                for (let i = nextPos.character - 1; i >= 0 && text[i] === '\\'; i--) {
                    backslashes++;
                }
                // Paired backslashes escape each other; only an odd run escapes
                // the quote, regardless of the direction used to scan the call.
                if (backslashes % 2 === 0) {
                    quoteChar = '';
                }
            }
        }

        if (isEndOfCodeLine) {
            if (unmatched[lookingForward ? 1 : 0].length === 0) {
                // We have found everything we need to in this direction. Continue looking in the other direction.
                flagsFinish[lookingForward ? 1 : 0] = true;
                lookingForward = !lookingForward;
            } else if (isEndOfFile) {
                // Have hit the start or end of the file without finding the matching bracket.
                flagAbort = true;
            }
        }
    }
    // On abort, the lines it went through, which extendSelection() still reads.
    return { startLine: poss[0].line, endLine: poss[1].line, aborted: flagAbort, joinedAbove };
}

/**
 * This function removes leading R comments from a block of code text
 * I.e. All blank and commented out lines are removed up until we hit the first
 * non-blank / non-comment line.
 * @param text A block of R code as a string
 */
export function removeLeadingComments(text: string): string {
    const textArray = text.split('\n');
    let endSearchIndex = 0;
    for (const lineContent of textArray) {
        if (lineContent.search('(^ *$|^ *#)') !== -1) {
            endSearchIndex += 1;
        } else {
            break;
        }
    }
    return textArray.slice(endSearchIndex).join('\n');
}
