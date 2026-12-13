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
        const { cleaned, endsInQuotes } = scanLine(this.getLine(line));
        const endsInOperator = doesLineEndInOperator(cleaned, endsInQuotes);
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

function doesLineEndInOperator(text: string, endsInQuotes: boolean) {
    // The line after a brace that opens a block starts a new statement in it. A `{` inside a
    // string that continues on the next line does not open a block.
    if (text.endsWith('{') && !endsInQuotes) {
        return false;
    }
    const endingOperatorIndex = text.search(
        /(\(|,|\+|!|\$|\^|&|\*|-|=|:|~|\||\/|\?|<|>|%.*%)(\s*|\s*#.*)$/,
    );
    const spacesOnlyIndex = text.search(/^\s*$/);

    return endingOperatorIndex >= 0 || spacesOnlyIndex >= 0;
}
