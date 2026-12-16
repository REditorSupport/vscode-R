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

const closingBracket: Record<string, string> = { '(': ')', '[': ']', '{': '}', '|': '|' };
const rawStringStart = /[rR](["'])(-*)([([{|])/y;

// For each line in [startLine, endLine), read as R code from the start of startLine, its last code
// outside strings, raw strings, backtick names and comments: that character (a string's closing
// quote, `%` for a `%op%`), '' if there is none, or undefined if the line ends inside a string.
// With mustClose, undefined if the lines end inside a string.
export function lexLineEnds(
    getLine: (line: number) => string,
    startLine: number,
    endLine: number,
    mustClose: boolean,
): (string | undefined)[] | undefined {
    const lineEnds: (string | undefined)[] = [];
    let end = ''; // what closes the current string: its quote, or `)"` and the like for a raw one
    for (let line = startLine; line < endLine; line++) {
        const text = getLine(line);
        let last = ''; // the last code character on the line so far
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
                    last = c;
                }
                i++;
            } else if (end) {
                const close = text.indexOf(end, i);
                if (close < 0) {
                    break;
                }
                i = close + end.length;
                last = end[end.length - 1];
                end = '';
            } else if (isComment(c)) {
                break;
            } else {
                rawStringStart.lastIndex = i;
                const raw = c === 'r' || c === 'R' ? rawStringStart.exec(text) : null;
                if (raw) {
                    end = closingBracket[raw[3]] + raw[2] + raw[1];
                    i += raw[0].length;
                } else if (isQuote(c)) {
                    end = c;
                    i++;
                } else if (c === '%' && text.indexOf('%', i + 1) > i) {
                    i = text.indexOf('%', i + 1) + 1;
                    last = '%';
                } else {
                    if (c.trim()) {
                        last = c;
                    }
                    i++;
                }
            }
        }
        lineEnds.push(end === '' ? last : undefined);
    }
    return mustClose && end ? undefined : lineEnds;
}

// Whether a line whose last code lexLineEnds() gave may continue on the next one: it ends in one
// of the operators doesLineEndInOperator() knows, has no code, or ends inside a string.
export function mayContinue(last: string | undefined): boolean {
    return last === undefined || last === '' || '(,+!$^&*-=:~|/?<>%'.includes(last);
}
