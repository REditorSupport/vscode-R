'use strict';

/**
 * Class to hold lines that have been fetched from the document after they have been preprocessed.
 */
export class LineCache {
    public endsInOperatorCache: Map<number, boolean>;
    public getLine: (line: number) => string;
    public lineCache: Map<number, string>;
    public lineCount: number;
    public constructor(getLine: (line: number) => string, lineCount: number) {
        this.getLine = getLine;
        this.lineCount = lineCount;
        this.lineCache = new Map<number, string>();
        this.endsInOperatorCache = new Map<number, boolean>();
    }
    // Returns [Line, EndsInOperator]
    public addLineToCache(line: number): [string, boolean] {
        const cleaned = cleanLine(this.getLine(line));
        const endsInOperator = doesLineEndInOperator(cleaned);
        this.lineCache.set(line, cleaned);
        this.endsInOperatorCache.set(line, endsInOperator);
        return [cleaned, endsInOperator];
    }
    public getEndsInOperatorFromCache(line: number): boolean {
        const lineInCache = this.endsInOperatorCache.get(line);
        if (lineInCache === undefined) {
            return this.addLineToCache(line)[1];
        }
        return lineInCache;
    }
    public getLineFromCache(line: number): string {
        const lineInCache = this.lineCache.get(line);
        if (lineInCache === undefined) {
            return this.addLineToCache(line)[0];
        }
        return lineInCache;
    }
}

function isQuote(c: string) {
    return c === '"' || c === "'" || c === '`';
}

function isComment(c: string) {
    return c === '#';
}

export function cleanLine(text: string): string {
    let cleaned = '';
    let withinQuotes = null;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (withinQuotes && c === '\\') {
            cleaned += c;
            if (i + 1 < text.length) {
                cleaned += text[++i];
            }
            continue;
        }
        if (isQuote(c)) {
            if (withinQuotes === null) {
                withinQuotes = c;
            } else if (withinQuotes === c) {
                withinQuotes = null;
            }
        }
        if (isComment(c) && !withinQuotes) {
            break;
        }

        cleaned += c;
    }
    return cleaned.trimEnd();
}

function doesLineEndInOperator(text: string) {
    const endingOperatorIndex = text.search(
        /(\(|,|\+|!|\$|\^|&|\*|-|=|:|~|\||\/|\?|<|>|%.*%)(\s*|\s*#.*)$/,
    );
    const spacesOnlyIndex = text.search(/^\s*$/);

    return endingOperatorIndex >= 0 || spacesOnlyIndex >= 0;
}

interface Lines {
    startLine: number;
    endLine: number;
}

// Blanks or a comment, the start of a raw string, a `%op%`, a word, or one character.
const rToken = /(\s+|#[^]*)|[rR](["'])(-*)([([{|])|%[^%]*%|([\p{L}\p{N}._]+)|[^]/uy;
const closingBracket: Record<string, string> = { '(': ')', '[': ']', '{': '}', '|': '|' };
const headerWords = ['if', 'for', 'while', 'function', '\\'];
// What a statement can't end in: these operators and these words.
const operators = '+!$^&*-=:~|/?<>%@';
const unfinishedWords = [...headerWords, 'else', 'repeat'];

// The position after the string that `end` closes, or 0 if it doesn't close in the text.
function skipString(text: string, start: number, end: string): number {
    if (end.length > 1) {
        return text.indexOf(end, start) < 0 ? 0 : text.indexOf(end, start) + end.length;
    }
    for (let i = start; i < text.length; i++) {
        if (text[i] === '\\') {
            i++;
        } else if (text[i] === end) {
            return i + 1;
        }
    }
    return 0;
}

/**
 * Reads lines as R code, and finds the innermost statement in a block that has the given line and
 * shares no line with the code around it. Blank lines and comments above a statement belong to it.
 * @param line The line to find the statement of.
 * @param getLine A function that returns the string at the given line of the document.
 * @param lineCount The number of lines in the document.
 * @param from The line to start reading at, in or above the block.
 * @returns undefined if there is no such statement, or the lines cannot be R code.
 */
export function findStatement(
    line: number,
    getLine: (line: number) => string,
    lineCount: number,
    from: number,
): Lines | undefined {
    // The open brackets: what closes each, whether it is the `(` of an `if (` etc., and where the
    // statement around it starts.
    const open: { close: string; header: boolean; start: number }[] = [];
    // Where the current statement starts, or Infinity if it is not one to find: the first, which
    // may have started above, and those that start in the middle of a line.
    let start = Infinity;
    let ended: Lines | undefined; // the statement that ended last, unless an `else` follows
    const hasLine = (s?: Lines) => !!s && s.startLine <= line && line <= s.endLine;
    let stringEnd = ''; // what closes the current string: its quote, or `)"` and the like
    let previous = ''; // the last token
    for (let l = from; l < lineCount; l++) {
        const text = getLine(l);
        let last = ''; // the last token on this line
        let i = 0;
        while (i < text.length) {
            if (stringEnd) {
                i = skipString(text, i, stringEnd);
                if (!i) {
                    break;
                }
                stringEnd = '';
                last = previous = '"';
                continue;
            }
            rToken.lastIndex = i;
            const match = rToken.exec(text);
            if (!match) {
                break;
            }
            const [token, blank, quote, dashes, bracket, word] = match;
            i += token.length;
            if (blank) {
                continue;
            }
            if (last === '"' && word && word !== 'else' && word !== 'in') {
                // No other word can follow a string. One above must still be being typed, and the
                // quote that opens the next string was read as its end.
                return undefined;
            }
            if (ended && token === 'else') {
                start = ended.startLine;
            } else if (hasLine(ended)) {
                return ended;
            }
            ended = undefined;
            if (start > l) {
                start = Infinity;
            }
            last = token;
            if (bracket) {
                stringEnd = closingBracket[bracket] + dashes + quote;
            } else if (isQuote(token)) {
                stringEnd = token;
            } else if (token === '(' || token === '[' || token === '{') {
                const header = token === '(' && headerWords.includes(previous);
                open.push({ close: closingBracket[token], header, start });
                start = token === '{' ? l + 1 : start;
            } else if (token === ')' || token === ']' || token === '}') {
                const opening = open.pop();
                if (opening?.close !== token) {
                    return undefined;
                }
                start = opening.start;
                last = opening.header ? 'if' : token; // what the header is for is still to come
            }
            previous = token;
        }
        const inBlock = !open.length || open[open.length - 1].close === '}';
        const unfinished = !last || operators.includes(last[0]) || unfinishedWords.includes(last);
        if (inBlock && !stringEnd && !unfinished) {
            ended = { startLine: start, endLine: l };
            start = l + 1;
        }
        if (!open.length && l >= line && start > line && !hasLine(ended)) {
            return undefined; // no statement that is still to end can have the given line
        }
    }
    return hasLine(ended) ? ended : undefined;
}
