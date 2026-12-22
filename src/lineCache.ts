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
// What a statement can't end in: these operators and these words.
const operators = '(,+!$^&*-=:~|/?<>%[@';
const headerWords = ['if', 'for', 'while', 'function', '\\'];
const unfinishedWords = [...headerWords, 'else', 'repeat', 'in'];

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

// Reads lines as R code, from the start of a given line on.
export class RReader {
    public readonly lines: RLine[] = [];
    // How many of the lines are sure to be read right. If they end inside a string, it may be one
    // still being typed, so only those before the line it opens on are.
    public sure = 0;
    public lastCode = -1; // the last of the lines with code
    private readonly getLine: (line: number) => string;
    private readonly startLine: number;
    private readonly open: boolean[] = []; // for each open bracket, whether it is of an `if (` etc.
    private stringEnd = ''; // what closes the current string: its quote, or `)"` and the like
    private previous = ''; // the last token

    public constructor(getLine: (line: number) => string, startLine: number) {
        this.getLine = getLine;
        this.startLine = startLine;
    }

    // Reads on to endLine, or only to the end of the string that the lines read so far end in.
    public readTo(endLine: number, stopAfterString = false) {
        while (this.startLine + this.lines.length <= endLine) {
            this.readLine(this.getLine(this.startLine + this.lines.length));
            if (stopAfterString && !this.stringEnd) {
                break;
            }
        }
    }

    private readLine(text: string) {
        let brackets = '';
        let last = ''; // the last token on this line
        let i = 0;
        while (i < text.length) {
            if (this.stringEnd) {
                i = skipString(text, i, this.stringEnd);
                if (!i) {
                    break;
                }
                this.stringEnd = '';
                last = this.previous = '"';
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
            if (token === 'else' && !last && this.lastCode >= 0) {
                this.lines[this.lastCode].continues = true;
            }
            last = token;
            if (bracket) {
                this.stringEnd = closingBracket[bracket] + dashes + quote;
            } else if (isQuote(token)) {
                this.stringEnd = token;
            } else if (token === '(' || token === '[' || token === '{') {
                brackets += token;
                this.open.push(token === '(' && headerWords.includes(this.previous));
            } else if (token === ')' || token === ']' || token === '}') {
                brackets += token;
                if (this.open.pop()) {
                    last = '('; // what the header is for is still to come
                }
            }
            this.previous = last;
        }
        const continues =
            this.stringEnd !== '' ||
            last === '' ||
            operators.includes(last[0]) ||
            unfinishedWords.includes(last);
        if (last) {
            this.lastCode = this.lines.length;
        }
        this.lines.push({ brackets, continues });
        if (!this.stringEnd) {
            this.sure = this.lines.length;
        }
    }
}
