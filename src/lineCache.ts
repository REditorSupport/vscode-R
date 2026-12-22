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

// A line of R code, for extendByBrackets(): its brackets outside strings and comments, and whether
// the statement on it goes on to the next line.
export interface RLine {
    brackets: string;
    continues: boolean;
}

// Blanks or a comment, the start of a raw string, a quote, a `%op%`, a word, or one character.
const rToken = /(\s+|#[^]*)|[rR](["'])(-*)([([{|])|["'`]|%[^%]*%|[\p{L}\p{N}._]+|[^]/uy;
const closingBracket: Record<string, string> = { '(': ')', '[': ']', '{': '}', '|': '|' };
// What a statement can't end in: the operators doesLineEndInOperator() knows, and these words.
const operators = '(,+!$^&*-=:~|/?<>%';
const headerWords = ['if', 'for', 'while', 'function', '\\'];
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

// Reads the lines from startLine to endLine as R code, from the start of startLine. If they end
// inside a string, it may be one still being typed, so only the lines before the first that ends
// inside a string are sure to be read right.
export function readAsR(
    getLine: (line: number) => string,
    startLine: number,
    endLine: number,
): { lines: RLine[]; sure: number } {
    const lines: RLine[] = [];
    let firstInString = -1;
    const open: boolean[] = []; // for each open bracket, whether it is the `(` of an `if (` etc.
    let stringEnd = ''; // what closes the current string: its quote, or `)"` and the like
    let previous = ''; // the last token
    let lastCode: RLine | undefined; // the last line with code
    for (let line = startLine; line <= endLine; line++) {
        const text = getLine(line);
        let brackets = '';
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
            const [token, blank, quote, dashes, bracket] = match;
            i += token.length;
            if (blank) {
                continue;
            }
            if (token === 'else' && !last && lastCode) {
                lastCode.continues = true;
            }
            last = token;
            if (bracket) {
                stringEnd = closingBracket[bracket] + dashes + quote;
            } else if (isQuote(token)) {
                stringEnd = token;
            } else if (token === '(' || token === '[' || token === '{') {
                brackets += token;
                open.push(token === '(' && headerWords.includes(previous));
            } else if (token === ')' || token === ']' || token === '}') {
                brackets += token;
                if (open.pop()) {
                    last = '('; // what the header is for is still to come
                }
            }
            previous = last;
        }
        if (stringEnd && firstInString < 0) {
            firstInString = lines.length;
        }
        const continues =
            stringEnd !== '' ||
            last === '' ||
            operators.includes(last[0]) ||
            unfinishedWords.includes(last);
        const read = { brackets, continues };
        lines.push(read);
        if (last) {
            lastCode = read;
        }
    }
    return { lines, sure: stringEnd ? firstInString : lines.length };
}
