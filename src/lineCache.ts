'use strict';

/**
 * Class to hold lines that have been fetched from the document after they have been preprocessed.
 */
export class LineCache {
    public endsInOperatorCache: Map<number, boolean>;
    public getLine: (line: number) => string;
    public lineCache: Map<number, string>;
    public lineCount: number;
    private lineEndsInString: boolean[] | undefined | null = null;
    public constructor(getLine: (line: number) => string, lineCount: number) {
        this.getLine = getLine;
        this.lineCount = lineCount;
        this.lineCache = new Map<number, string>();
        this.endsInOperatorCache = new Map<number, boolean>();
    }
    // Returns [Line, EndsInOperator]
    public addLineToCache(line: number): [string, boolean] {
        const { cleaned, endsInQuotes } = scanLine(this.getLine(line));
        // The line after a `{` that opens a block starts a new statement in the block. A `{`
        // inside a string that goes on to the next line opens nothing, and the string can
        // have started on an earlier line.
        const opensBlock = cleaned.endsWith('{') && !endsInQuotes && this.endsOutsideStrings(line);
        const endsInOperator = !opensBlock && doesLineEndInOperator(cleaned);
        this.lineCache.set(line, cleaned);
        this.endsInOperatorCache.set(line, endsInOperator);
        return [cleaned, endsInOperator];
    }
    // Whether a line ends outside every string, from one pass over the whole document. False if
    // the document ends inside a string, as when code is half-written, since then it is unknown.
    private endsOutsideStrings(line: number): boolean {
        if (this.lineEndsInString === null) {
            this.lineEndsInString = lexStrings(this.getLine, this.lineCount);
        }
        return this.lineEndsInString?.[line] === false;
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
    return scanLine(text).cleaned;
}

// Removes a trailing comment and trailing spaces, and tells whether the line ends inside quotes.
function scanLine(text: string): { cleaned: string; endsInQuotes: boolean } {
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
    return { cleaned: cleaned.trimEnd(), endsInQuotes: withinQuotes !== null };
}

function doesLineEndInOperator(text: string) {
    const endingOperatorIndex = text.search(
        /(\(|,|\+|!|\$|\^|&|\*|-|=|:|~|\||\/|\?|<|>|%.*%)(\s*|\s*#.*)$/,
    );
    const spacesOnlyIndex = text.search(/^\s*$/);

    return endingOperatorIndex >= 0 || spacesOnlyIndex >= 0;
}

const closingBracket: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

// For each line, whether it ends inside a string, a raw string or a backtick name. Undefined if
// the last line does.
function lexStrings(getLine: (line: number) => string, lineCount: number): boolean[] | undefined {
    const endsInString: boolean[] = [];
    let end = ''; // what closes the current string: its quote, or `)"` and the like for a raw one
    for (let line = 0; line < lineCount; line++) {
        const text = getLine(line);
        let i = 0;
        while (i < text.length) {
            const c = text[i];
            if (end.length === 1) {
                if (c === '\\') {
                    i += 2;
                    continue;
                }
                if (c === end) {
                    end = '';
                }
                i++;
            } else if (end) {
                const close = text.indexOf(end, i);
                if (close < 0) {
                    break;
                }
                i = close + end.length;
                end = '';
            } else if (isComment(c)) {
                break;
            } else {
                const raw =
                    (c === 'r' || c === 'R') && !/[\p{L}\p{N}._]/u.test(text[i - 1] ?? '')
                        ? /^[rR](["'])(-*)([([{])/.exec(text.slice(i))
                        : null;
                if (raw) {
                    end = closingBracket[raw[3]] + raw[2] + raw[1];
                    i += raw[0].length;
                } else if (isQuote(c)) {
                    end = c;
                    i++;
                } else if (c === '%' && text.indexOf('%', i + 1) > i) {
                    i = text.indexOf('%', i + 1) + 1;
                } else {
                    i++;
                }
            }
        }
        endsInString.push(end !== '');
    }
    return end ? undefined : endsInString;
}
