import * as vscode from 'vscode';
import { RToken, tokenizeR } from './rTokens';

interface IndentFrame {
    closer: string;
    openerIndent: number;
    bodyIndent: number;
    controlHeader?: string;
    elseIndents?: number[];
    continuation?: { indent: number; controlBody?: boolean };
}

const closingBrackets = new Map([
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
]);
const controlHeaders = new Set(['if', 'for', 'while', 'function', '\\']);
const continuationOperators = new Set([
    '|>',
    '<-',
    '<<-',
    '->',
    '->>',
    '=',
    '+',
    '-',
    '*',
    '**',
    '/',
    '^',
    ':',
    '~',
    '?',
    '==',
    '!=',
    '!',
    '<',
    '>',
    '<=',
    '>=',
    '&',
    '&&',
    '|',
    '||',
    '$',
    '@',
    '::',
    ':::',
]);

function indentWidth(text: string, tabSize: number): number {
    let width = 0;
    for (const char of text) {
        width += char === '\t' ? tabSize - (width % tabSize) : 1;
    }
    return width;
}

export async function reindentR(selectedOnly: boolean): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.languageId !== 'r') {
        return;
    }
    const { document, options, selections } = editor;
    const tabSize = typeof options.tabSize === 'number' ? options.tabSize : 4;
    const insertSpaces = options.insertSpaces !== false;
    const indentSize =
        insertSpaces && typeof options.indentSize === 'number' ? options.indentSize : tabSize;
    const selectedLines = new Set<number>();
    let lastLine = document.lineCount - 1;
    if (selectedOnly) {
        lastLine = 0;
        for (const { start, end } of selections) {
            const last = end.character === 0 && end.line > start.line ? end.line - 1 : end.line;
            lastLine = Math.max(lastLine, last);
            for (let line = start.line; line <= last; line++) {
                selectedLines.add(line);
            }
        }
    }

    const replacements: { range: vscode.Range; text: string }[] = [];
    const tokens = tokenizeR(document.getText());
    let next = tokens.next().value;
    let literalEnd = 0;
    let pendingHeader: string | undefined;
    const frames: IndentFrame[] = [{ closer: '', openerIndent: 0, bodyIndent: 0 }];

    function closeFrame() {
        const frame = frames.pop()!;
        if (frame.controlHeader === 'if') {
            const parent = frames.at(-1)!;
            (parent.elseIndents ??= []).push(frame.openerIndent);
        }
        return frame;
    }

    for (let line = 0; line <= lastLine; line++) {
        const { text, range } = document.lineAt(line);
        const lineStart = document.offsetAt(range.start);
        const lineEnd = lineStart + text.length;
        const inLiteral = lineStart < literalEnd;
        const lineTokens: RToken[] = [];
        while (next && next.start < lineEnd) {
            lineTokens.push(next);
            if (next.literal) {
                literalEnd = next.end;
            }
            next = tokens.next().value;
        }

        // Closing delimiters at the start of a line align with their openers.
        let closed: IndentFrame | undefined;
        let index = 0;
        while (index < lineTokens.length && frames.at(-1)!.closer === lineTokens[index].text) {
            closed = closeFrame();
            index++;
        }

        const frame = frames.at(-1)!;
        const indentation = text.match(/^[ \t]*/)![0];
        const canEdit =
            !inLiteral &&
            indentation.length < text.length &&
            (!selectedOnly || selectedLines.has(line));
        const continuation = frame.continuation;
        const startsElse = lineTokens[index]?.text === 'else';
        const startsControlBlock = continuation?.controlBody && lineTokens[index]?.text === '{';
        if (!inLiteral && !closed && !continuation && !startsElse && lineTokens.length) {
            frame.elseIndents = undefined;
        }
        const continuedIndent = startsControlBlock
            ? continuation.indent - indentSize
            : continuation?.indent;
        const elseIndent = startsElse ? frame.elseIndents?.at(-1) : undefined;
        const ideal = elseIndent ?? closed?.openerIndent ?? continuedIndent ?? frame.bodyIndent;
        // Unselected openers keep their actual indentation as the anchor for selected lines.
        const lineIndent = canEdit || inLiteral ? ideal : indentWidth(indentation, tabSize);
        if (canEdit) {
            const replacement = insertSpaces
                ? ' '.repeat(ideal)
                : '\t'.repeat(Math.floor(ideal / tabSize)) + ' '.repeat(ideal % tabSize);
            if (replacement !== indentation) {
                replacements.push({
                    range: new vscode.Range(line, 0, line, indentation.length),
                    text: replacement,
                });
            }
        }

        if (startsControlBlock) {
            frame.continuation = undefined;
        }
        let previous = lineTokens[index - 1]?.text ?? pendingHeader;
        for (; index < lineTokens.length; index++) {
            const token = lineTokens[index].text;
            const closer = closingBrackets.get(token);
            closed = undefined;
            if (closer) {
                frames.push({
                    closer,
                    openerIndent: lineIndent,
                    bodyIndent: lineIndent + indentSize,
                    controlHeader:
                        token === '(' && controlHeaders.has(previous ?? '') ? previous : undefined,
                });
            } else if (frames.at(-1)!.closer === token) {
                closed = closeFrame();
            } else if (token === 'else') {
                frames.at(-1)!.elseIndents?.pop();
            } else if (token === ';' || token === ',') {
                frames.at(-1)!.elseIndents = undefined;
            }
            previous = token;
        }

        if (lineTokens.length === 0 || previous === undefined) {
            // Carry pending continuation indentation across blank lines and comments.
            continue;
        }
        pendingHeader = controlHeaders.has(previous) ? previous : undefined;
        if (pendingHeader) {
            continue;
        }
        const current = frames.at(-1)!;
        if (closed?.controlHeader || previous === 'else' || previous === 'repeat') {
            const headerIndent = closed?.controlHeader ? closed.openerIndent : lineIndent;
            current.continuation = { indent: headerIndent + indentSize, controlBody: true };
        } else if (
            continuationOperators.has(previous) ||
            (previous.length > 1 && previous.startsWith('%') && previous.endsWith('%'))
        ) {
            // Reuse the same indent for every stage of a chain, including a
            // stage that ends by closing a call opened on a preceding line.
            if (!current.continuation || current.continuation.controlBody) {
                current.continuation = {
                    indent: Math.max(current.bodyIndent, lineIndent) + indentSize,
                };
            }
        } else {
            current.continuation = undefined;
        }
    }

    if (replacements.length) {
        await editor.edit((edit) => {
            for (const replacement of replacements) {
                edit.replace(replacement.range, replacement.text);
            }
        });
    }
}
