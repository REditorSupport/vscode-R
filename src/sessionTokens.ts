interface Token {
    text: string;
    start: number;
    end: number;
    name?: string;
}

/** Only lexical structure is needed. Never evaluate a call or its default arguments. */
export function sessionTokens(text: string, cursor = Infinity): Token[] {
    const result: Token[] = [];
    for (let i = 0; i < text.length && i <= cursor;) {
        const start = i,
            char = text[i];
        if (/\s/.test(char)) {
            i++;
            continue;
        }
        if (char === '#') {
            const end = text.indexOf('\n', i);
            i = end < 0 ? text.length : end + 1;
            if (cursor <= (end < 0 ? text.length : end)) {
                result.push({ text: '#', start, end: i });
            }
            continue;
        }
        const raw = /^[rR](["'])(-*)([([{])/.exec(text.slice(i));
        if (raw) {
            const closing = ')]}'['([{'.indexOf(raw[3])];
            const delimiter = `${closing}${raw[2]}${raw[1]}`;
            const end = text.indexOf(delimiter, i + raw[0].length);
            i = end < 0 ? text.length : end + delimiter.length;
        } else if ('"\'`'.includes(char)) {
            i++;
            let closed = false;
            while (i < text.length) {
                if (text[i] === '\\') {
                    i = Math.min(i + 2, text.length);
                } else if (text[i++] === char) {
                    closed = true;
                    break;
                }
            }
            if (char === '`' && closed) {
                result.push({
                    text: text.slice(start, i),
                    start,
                    end: i,
                    name: text.slice(start + 1, i - 1).replace(/\\([\\`])/g, '$1'),
                });
                continue;
            }
        } else {
            // Keep numeric suffixes and assignment operators out of the name stream.
            const literal = /^(?:(?:\d|\.\d)[\p{L}\p{N}._]*|<<-|->>|<-|->|==|%[^%\n]*%)/u.exec(
                text.slice(i),
            )?.[0];
            if (literal) {
                i += literal.length;
                result.push({ text: literal, start, end: i });
                continue;
            }
            const name = /^[\p{L}_.][\p{L}\p{N}._]*/u.exec(text.slice(i))?.[0];
            if (name) {
                i += name.length;
                result.push({ text: name, name, start, end: i });
                continue;
            }
            i++;
        }
        result.push({ text: text.slice(start, i), start, end: i });
    }
    return result;
}

// In R, parentheses and brackets allow a newline before a member operator.
// Braces restore statement boundaries, even inside a call.
function grouped(tokens: Token[], before: number): boolean {
    const stack: string[] = [];
    for (let i = 0; i < before; i++) {
        const part = tokens[i].text;
        if (part === '(' || part === '[' || part === '{') {
            stack.push(part);
        } else if (part === ')' || part === ']' || part === '}') {
            const open = stack.pop();
            if (!open || '([{'.indexOf(open) !== ')]}'.indexOf(part)) {
                return false;
            }
        }
    }
    return stack.at(-1) === '(' || stack.at(-1) === '[';
}

/** Recognize a direct R symbol path, never the suffix of a call or namespace. */
export function sessionPath(tokens: Token[], text: string, trailingOperator?: Token) {
    let first = tokens.length - 1;
    let operator = trailingOperator;
    let crossesLine = false;
    for (;;) {
        const name = tokens[first];
        if (!name?.name) {
            return;
        }
        // A newline after $ or @ continues the path. Before it, a completed
        // expression may already have ended, including at a trailing comment.
        if (operator && text.slice(name.end, operator.start).includes('\n')) {
            crossesLine = true;
        }
        operator = tokens[first - 1];
        if (operator?.text !== '$' && operator?.text !== '@') {
            break;
        }
        first -= 2;
    }
    if (crossesLine && !grouped(tokens, first)) {
        return;
    }
    if (tokens[first - 1]?.text === ':' && tokens[first - 2]?.text === ':') {
        return;
    }
    return {
        expression: tokens
            .slice(first)
            .map((part) => part.text)
            .join(''),
        symbol: first === tokens.length - 1 ? tokens[first].name : undefined,
        start: tokens[first].start,
    };
}
