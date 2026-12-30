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

// Blanks or a comment, the start of a raw string, a `%op%`, a word, or one character.
const rToken = /(\s+|#[^]*)|[rR](["'])(-*)([([{|])|%[^%]*%|([\p{L}\p{N}._]+)|[^]/uy;
const closingBracket: Record<string, string> = { '(': ')', '[': ']', '{': '}', '|': '|' };
const headerWords = ['if', 'for', 'while', 'function', '\\'];
// What a statement can't end in: these operators and these words.
const operators = '+!$^&*-=:~|/?<>%@';
const unfinishedWords = [...headerWords, 'else', 'repeat'];

interface Lines {
    startLine: number;
    endLine: number;
}

// The position after the string that `end` closes, or 0 if it doesn't close in the text.
function skipString(text: string, start: number, end: string): number {
    if (end.length > 1) {
        const at = text.indexOf(end, start);
        return at < 0 ? 0 : at + end.length;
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
 * Reads the selected lines as R code, and finds the innermost statement in a `{` block that has the
 * given line and shares no line with the code around it. Blank lines and comments above a statement
 * belong to it.
 * @param line The line to find the statement of.
 * @param getLine A function that returns the string at the given line of the document.
 * @param selected The lines to read.
 * @returns The lines of the statement. If there is none, or they can't be R code, those selected.
 */
export function narrowToStatement(
    line: number,
    getLine: (line: number) => string,
    selected: Lines,
): Lines {
    // The open brackets: what closes each, whether it is the `(` of an `if (` etc., and where the
    // statement around it starts.
    const open: { close: string; header: boolean; start: number }[] = [];
    let start = Infinity; // of the current statement, if that is at the start of a line
    let ended: Lines | undefined; // the statement that ended last, unless an `else` follows
    let stringEnd = ''; // what closes the current string: its quote, or `)"` and the like
    let previous = ''; // the last token
    for (let l = selected.startLine; l <= selected.endLine; l++) {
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
            const [token, blank, quote, dashes, bracket, word] = rToken.exec(text)!;
            i += token.length;
            if (blank) {
                continue;
            }
            if (last === '"' && word && word !== 'else' && word !== 'in') {
                // No other word can follow a string. One above must still be being typed, and the
                // quote that opens the next string was read as its end.
                return selected;
            }
            if (ended && token === 'else') {
                start = ended.startLine;
            } else if (ended && ended.startLine <= line && line <= ended.endLine) {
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
                    return selected;
                }
                start = opening.start;
                last = opening.header ? 'if' : token; // what the header is for is still to come
            }
            previous = token;
        }
        const inBlock = open[open.length - 1]?.close === '}';
        const unfinished = !last || operators.includes(last[0]) || unfinishedWords.includes(last);
        if (inBlock && !stringEnd && !unfinished) {
            ended = { startLine: start, endLine: l };
            start = l + 1;
        }
    }
    return selected;
}
