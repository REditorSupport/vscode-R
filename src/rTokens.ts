export interface RToken {
    text: string;
    end: number;
    start: number;
    name?: string;
    literal?: boolean;
}

/** Scan source offsets without evaluating R code, including incomplete literals. */
export function* tokenizeR(text: string): Generator<RToken, void> {
    const comment = /#[^\r\n]*/y;
    const rawString = /[rR](['"])(-*)([([{])/y;
    const identifier = /[\p{L}_.][\p{L}\p{N}._]*/uy;
    const operator = /(?:%[^%\r\n]*%|:::|::|<<-|->>|<-|->|\|>|\|\||&&|<=|>=|==|!=|\*\*)/y;
    for (let i = 0; i < text.length;) {
        const start = i;
        const char = text[i];
        if (/\s/.test(char)) {
            i++;
            continue;
        }
        if (char === '#') {
            comment.lastIndex = i;
            comment.exec(text);
            i = comment.lastIndex;
            continue;
        }

        rawString.lastIndex = i;
        const raw = rawString.exec(text);
        if (raw) {
            const closing = ')]}'['([{'.indexOf(raw[3])];
            const delimiter = closing + raw[2] + raw[1];
            const end = text.indexOf(delimiter, rawString.lastIndex);
            i = end < 0 ? text.length : end + delimiter.length;
            yield { text: text.slice(start, i), start, end: i, literal: true };
            continue;
        }
        if (char === '"' || char === "'" || char === '`') {
            let closed = false;
            i++;
            while (i < text.length) {
                if (text[i] === '\\') {
                    i = Math.min(i + 2, text.length);
                } else if (text[i++] === char) {
                    closed = true;
                    break;
                }
            }
            const name =
                char === '`' && closed
                    ? text.slice(start + 1, i - 1).replace(/\\([\\`])/g, '$1')
                    : undefined;
            yield { text: text.slice(start, i), start, end: i, name, literal: true };
            continue;
        }

        identifier.lastIndex = i;
        const name = identifier.exec(text)?.[0];
        if (name) {
            i = identifier.lastIndex;
            yield { text: name, start, end: i, name };
            continue;
        }

        operator.lastIndex = i;
        const value = operator.exec(text)?.[0] ?? char;
        i += value.length;
        yield { text: value, start, end: i };
    }
}
