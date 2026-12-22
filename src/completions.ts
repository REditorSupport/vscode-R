'use strict';
import * as vscode from 'vscode';

import * as session from './session';
import { sessionPath, sessionTokens } from './sessionTokens';
import { PipelineSourceCache } from './pipelineCompletion';
import { withRpcCancellation } from './nativeRpc';
import { globalRHelp } from './extension';
import { config, ToRStringLiteral } from './util';
import { getChunks } from './rmarkdown';
import { getRmdCompletionRange } from './completionRange';

// Get with names(roxygen2:::default_tags())
const roxygenTagCompletionItems = [
    'export',
    'exportClass',
    'exportMethod',
    'exportPattern',
    'import',
    'importClassesFrom',
    'importFrom',
    'importMethodsFrom',
    'rawNamespace',
    'S3method',
    'useDynLib',
    'aliases',
    'author',
    'backref',
    'concept',
    'describeIn',
    'description',
    'details',
    'docType',
    'encoding',
    'evalRd',
    'example',
    'examples',
    'family',
    'field',
    'format',
    'inherit',
    'inheritParams',
    'inheritDotParams',
    'inheritSection',
    'keywords',
    'method',
    'name',
    'md',
    'noMd',
    'noRd',
    'note',
    'param',
    'rdname',
    'rawRd',
    'references',
    'return',
    'section',
    'seealso',
    'slot',
    'source',
    'template',
    'templateVar',
    'title',
    'usage',
].map((x: string) => new vscode.CompletionItem(`${x} `));

async function cancellableSessionRequest(
    data: Record<string, unknown>,
    target: session.Session,
    token?: vscode.CancellationToken,
): Promise<unknown> {
    if (!token) {
        return session.sessionRequest(data, target);
    }
    const controller = new AbortController();
    const cancellation = token.onCancellationRequested(() => controller.abort());
    if (token.isCancellationRequested) {
        controller.abort();
    }
    try {
        return await session.sessionRequest(data, target, { signal: controller.signal });
    } finally {
        cancellation.dispose();
    }
}

async function ensureWorkspace(
    target: session.Session,
    token?: vscode.CancellationToken,
): Promise<boolean> {
    const controller = token && new AbortController();
    const cancellation = token?.onCancellationRequested(() => controller?.abort());
    if (token?.isCancellationRequested) {
        controller?.abort();
    }
    try {
        await withRpcCancellation(() => session.ensureSessionWorkspace(target), controller?.signal);
        return !token?.isCancellationRequested;
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
            return false;
        }
        throw error;
    } finally {
        cancellation?.dispose();
    }
}

export class HoverProvider implements vscode.HoverProvider {
    async provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        token?: vscode.CancellationToken,
    ): Promise<vscode.Hover | null> {
        if (token?.isCancellationRequested) {
            return null;
        }
        const version = document.version;
        const target = session.sessionForDocument(document.uri);
        if (!target?.workspaceData?.globalenv) {
            return null;
        }

        if (document.languageId === 'rmd') {
            const chunks = getChunks(document);
            const chunk = chunks.find(
                (chunk) =>
                    chunk.language === 'r' &&
                    chunk.startLine < position.line &&
                    chunk.endLine > position.line,
            );
            if (!chunk) {
                return null;
            }
        }

        let hoverRange = document.getWordRangeAtPosition(position);
        if (!hoverRange || target.workspaceUnavailable) {
            return null;
        }
        let hoverText = null;

        const symbol = document.getText(hoverRange);
        const prefix = document
            .lineAt(position.line)
            .text.slice(0, hoverRange.start.character)
            .trimEnd();
        // Workspace snapshots already contain simple-symbol summaries and function
        // formals. Use those while R is busy, and avoid an IPC round trip on every hover.
        const functionHover = (): vscode.Hover | undefined => {
            const cached = /[$@:]/.test(prefix.slice(-1))
                ? undefined
                : target.workspaceData.globalenv[symbol];
            if (cached && ['closure', 'builtin'].includes(cached.type)) {
                return new vscode.Hover(
                    new vscode.MarkdownString().appendCodeblock(cached.str, 'r'),
                    hoverRange,
                );
            }
        };
        const immediate = functionHover();
        if (immediate) {
            return immediate;
        }
        if (
            !(await ensureWorkspace(target, token)) ||
            document.version !== version ||
            session.sessionForDocument(document.uri) !== target
        ) {
            return null;
        }
        const refreshed = functionHover();
        if (refreshed) {
            return refreshed;
        }

        if (session.globalPipePath || target.requester) {
            const exprRegex = /([a-zA-Z0-9._$@ ])+(?<![@$])/;
            hoverRange = document
                .getWordRangeAtPosition(position, exprRegex)
                ?.with({ end: hoverRange?.end });
            if (!hoverRange) {
                return null;
            }
            const expr = document.getText(hoverRange);
            const response = (await cancellableSessionRequest(
                {
                    method: 'hover',
                    params: { expr: expr },
                },
                target,
                token,
            )) as { str: string };

            if (
                token?.isCancellationRequested ||
                document.version !== version ||
                session.sessionForDocument(document.uri) !== target
            ) {
                return null;
            }
            if (response) {
                hoverText = response.str;
            }
        } else {
            const symbol = document.getText(hoverRange);
            const str = target.workspaceData.globalenv[symbol]?.str;

            if (str) {
                hoverText = str;
            }
        }

        if (hoverText) {
            return new vscode.Hover(`\`\`\`\n${hoverText}\n\`\`\``, hoverRange);
        }

        return null;
    }
}

export class HelpLinkHoverProvider implements vscode.HoverProvider {
    async provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        cancellation?: vscode.CancellationToken,
    ): Promise<vscode.Hover | null> {
        if (
            cancellation?.isCancellationRequested ||
            !config().get<boolean>('helpPanel.enableHoverLinks')
        ) {
            return null;
        }

        if (document.languageId === 'rmd') {
            const chunks = getChunks(document);
            const chunk = chunks.find(
                (chunk) =>
                    chunk.language === 'r' &&
                    chunk.startLine < position.line &&
                    chunk.endLine > position.line,
            );
            if (!chunk) {
                return null;
            }
        }

        const re = /([a-zA-Z0-9._:])+/;
        const wordRange = document.getWordRangeAtPosition(position, re);
        if (!wordRange) {
            return null;
        }
        const version = document.version;
        const token = document.getText(wordRange);
        const aliases = (await globalRHelp?.getMatchingAliases(token)) || [];
        if (
            !aliases.length ||
            cancellation?.isCancellationRequested ||
            document.isClosed ||
            document.version !== version
        ) {
            return null;
        }
        const mds = aliases.map((a) => {
            const cmdText = `${a.package}::${a.alias}`;
            const args = [`/library/${a.package}/html/${a.name}.html`];
            const encodedArgs = encodeURIComponent(JSON.stringify(args));
            const cmd = 'command:r.helpPanel.openForPath';
            const cmdUri = vscode.Uri.parse(`${cmd}?${encodedArgs}`);
            return `[\`${cmdText}\`](${cmdUri.toString()})`;
        });
        const md = new vscode.MarkdownString(mds.join('  \n'));
        md.isTrusted = true;
        return new vscode.Hover(md, wordRange);
    }
}

export class StaticCompletionItemProvider implements vscode.CompletionItemProvider {
    provideCompletionItems(
        document: vscode.TextDocument,
        position: vscode.Position,
    ): vscode.CompletionItem[] | undefined {
        if (document.languageId === 'rmd') {
            const chunks = getChunks(document);
            const chunk = chunks.find(
                (chunk) =>
                    chunk.language === 'r' &&
                    chunk.startLine < position.line &&
                    chunk.endLine > position.line,
            );
            if (!chunk) {
                return undefined;
            }
        }

        if (document.lineAt(position).text.startsWith("#'")) {
            return roxygenTagCompletionItems;
        }

        return undefined;
    }
}

// Restrict live inspection to names and $/@ paths. Scope, dispatch and
// inference belong to the language tools.
interface MemberAccess {
    expression: string;
    symbol?: string;
    operator: '$' | '@';
    range: vscode.Range;
}

// Scan from a known boundary. Cutting off the prefix can start the scan
// inside a multiline string or in the middle of another receiver.
function sessionRegion(
    document: vscode.TextDocument,
    position: vscode.Position,
    startLine: number,
) {
    const start = new vscode.Position(startLine, 0);
    const base = document.offsetAt(start);
    const end = document.lineAt(position).range.end;
    if (document.offsetAt(end) - base > 200_000) {
        return;
    }
    const text = document.getText(new vscode.Range(start, end));
    const cursor = document.offsetAt(position) - base;
    return { base, text, cursor, tokens: sessionTokens(text, cursor) };
}

function memberAccess(
    document: vscode.TextDocument,
    position: vscode.Position,
    startLine: number,
): MemberAccess | 'tooLong' | undefined {
    const region = sessionRegion(document, position, startLine);
    if (!region) {
        return 'tooLong';
    }
    const { base, text, cursor, tokens } = region;
    let last = tokens.at(-1);
    if (last?.start === cursor && !last.name && !last.text.startsWith('`')) {
        tokens.pop();
        last = tokens.at(-1);
    }
    const word =
        last && (last.name || last.text.startsWith('`')) && last.end >= cursor
            ? tokens.pop()
            : undefined;
    const trailingOperator = tokens.pop();
    const operator = trailingOperator?.text;
    if ((operator !== '$' && operator !== '@') || word?.text.includes('\n')) {
        return;
    }
    const path = sessionPath(tokens, text, trailingOperator);
    if (!path) {
        return;
    }
    return {
        expression: path.expression,
        symbol: path.symbol,
        operator,
        range: word
            ? new vscode.Range(
                  document.positionAt(base + word.start),
                  // An unfinished quoted name absorbs the rest of the line.
                  // Only a complete name has a known end beyond the cursor.
                  word.name === undefined ? position : document.positionAt(base + word.end),
              )
            : new vscode.Range(position, position),
    };
}

function rStartLine(document: vscode.TextDocument, position: vscode.Position) {
    if (document.languageId === 'r') {
        return 0;
    }
    if (document.languageId === 'rmd') {
        const chunk = getChunks(document).find(
            (c) => c.language === 'r' && c.startLine < position.line && position.line < c.endLine,
        );
        if (chunk) {
            return chunk.startLine + 1;
        }
    }
    return undefined;
}

async function readMembers(
    document: vscode.TextDocument,
    access: MemberAccess,
    token: vscode.CancellationToken,
) {
    const target = session.sessionForDocument(document.uri);
    if (!target || target.workspaceUnavailable || token.isCancellationRequested) {
        return;
    }
    const version = document.version;
    const { requester, socket } = target;
    const snapshot = target.workspaceData;
    const revision = snapshot.revision;
    const current = () =>
        !token.isCancellationRequested &&
        !document.isClosed &&
        document.version === version &&
        session.sessionForDocument(document.uri) === target &&
        !target.workspaceUnavailable &&
        target.requester === requester &&
        target.socket === socket &&
        target.workspaceData.revision === revision &&
        (revision !== undefined || target.workspaceData === snapshot);
    const { expression, operator, symbol, range } = access;
    let items: vscode.CompletionItem[] = [];
    if (session.globalPipePath || requester) {
        const response = (await cancellableSessionRequest(
            { method: 'completion', params: { expr: expression, trigger: operator } },
            target,
            token,
        )) as RObjectElement[] | undefined;
        if (response) {
            items = getCompletionItemsFromElements(response, '[session]');
        }
    } else if (symbol) {
        const object = target.workspaceData.globalenv[symbol];
        const names = operator === '$' ? object?.names : object?.slots;
        if (names) {
            items = getCompletionItems(
                names,
                vscode.CompletionItemKind.Text,
                '[session]',
                new vscode.MarkdownString().appendText('Element of ' + expression),
                true,
            );
        }
    }
    if (!current()) {
        return;
    }
    const quoted = document.getText(range).startsWith('`');
    for (const item of items) {
        item.range = range;
        if (quoted && typeof item.label === 'string') {
            item.filterText = ToRStringLiteral(item.label, '`');
        }
    }
    return { items, current };
}

export function registerSessionCompletionProviders(): vscode.Disposable {
    return vscode.Disposable.from(
        vscode.languages.registerCompletionItemProvider(
            ['r', 'rmd'],
            new LiveCompletionItemProvider(),
            // Return an empty list on member triggers so the editor can discard
            // any previously shown globals before asking the fallback provider.
            '$',
            '@',
            '[',
            '(',
            ',',
            '"',
            "'",
        ),
        // A wildcard scores lower than an R selector. An independent language
        // extension's results take precedence without inspecting them.
        vscode.languages.registerCompletionItemProvider(
            '*',
            new LiveCompletionItemProvider('members'),
            '$',
            '@',
        ),
    );
}

export async function completeFromSession(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        return;
    }
    const { document, selection } = editor;
    const start = rStartLine(document, selection.active);
    const access =
        start === undefined ? undefined : memberAccess(document, selection.active, start);
    if (access === 'tooLong') {
        void vscode.window.showInformationMessage(
            'Session completion can scan up to 200,000 UTF-16 code units from the start of the file or R chunk through the end of this line.',
        );
        return;
    }
    if (!access || editor.selections.length !== 1 || !selection.isEmpty) {
        void vscode.window.showInformationMessage(
            'Place one cursor after $ or @, or in a member name, to complete from R.',
        );
        return;
    }
    const source = new vscode.CancellationTokenSource();
    const onChange = vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document === document && event.contentChanges.length) {
            source.cancel();
        }
    });
    try {
        const result = await readMembers(document, access, source.token);
        if (source.token.isCancellationRequested) {
            return;
        }
        if (!result?.items.length) {
            void vscode.window.showInformationMessage(
                'No live members are available for this expression in the current R session.',
            );
            return;
        }
        const samePosition = () =>
            vscode.window.activeTextEditor === editor &&
            editor.selections.length === 1 &&
            editor.selection.isEqual(selection) &&
            result.current();
        if (!samePosition()) {
            return;
        }
        const choices = result.items.map((item) => ({
            label: typeof item.label === 'string' ? item.label : item.label.label,
        }));
        const choice = await vscode.window.showQuickPick(
            choices,
            {
                title: 'Complete from R Session',
                placeHolder: access.expression + access.operator,
            },
            source.token,
        );
        if (choice && samePosition()) {
            await editor.edit((edit) => edit.replace(access.range, rName(choice.label)));
        }
    } finally {
        onChange.dispose();
        source.dispose();
    }
}

export class LiveCompletionItemProvider implements vscode.CompletionItemProvider {
    constructor(private readonly mode: 'ordinary' | 'members' = 'ordinary') {}
    private readonly pipelineSources = new WeakMap<vscode.TextDocument, PipelineSourceCache>();

    async provideCompletionItems(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken,
        completionContext: vscode.CompletionContext,
    ): Promise<vscode.CompletionItem[]> {
        const items: vscode.CompletionItem[] = [];
        if (token.isCancellationRequested || document.isClosed) {
            return items;
        }
        const trigger = completionContext.triggerCharacter;
        const memberTrigger = trigger === '$' || trigger === '@';
        if (trigger && memberTrigger !== (this.mode === 'members')) {
            return items;
        }
        const codeStartLine = rStartLine(document, position);
        if (codeStartLine === undefined) {
            return items;
        }
        if (!trigger || memberTrigger) {
            const member = memberAccess(document, position, codeStartLine);
            const access = member === 'tooLong' ? undefined : member;
            if (this.mode === 'members') {
                return access ? ((await readMembers(document, access, token))?.items ?? []) : [];
            }
            // Manual and incomplete-list retriggers have no trigger character.
            // Globals would suppress the lower-priority member fallback here.
            if (access) {
                return [];
            }
        }
        const version = document.version;
        const range = getRmdCompletionRange(document, position);
        const activeSession = session.sessionForDocument(document.uri);
        if (!activeSession?.workspaceData?.globalenv || activeSession.workspaceUnavailable) {
            return items;
        }
        // Existing metadata stays usable while R is busy. The document lookup
        // starts dirty refreshes in the background; only an empty cache must wait.
        if (!Object.keys(activeSession.workspaceData.globalenv).length) {
            if (
                !(await ensureWorkspace(activeSession, token)) ||
                document.version !== version ||
                session.sessionForDocument(document.uri) !== activeSession
            ) {
                return items;
            }
        }
        const revision = activeSession.workspaceData.revision;

        if (trigger === undefined) {
            const globalenv: session.GlobalEnv = activeSession.workspaceData.globalenv;
            Object.keys(globalenv).forEach((key) => {
                const obj = globalenv[key];
                const item = new vscode.CompletionItem(
                    key,
                    obj.type === 'closure' || obj.type === 'builtin'
                        ? vscode.CompletionItemKind.Function
                        : vscode.CompletionItemKind.Field,
                );
                item.detail = '[session]';
                item.insertText = rName(key);
                item.documentation = new vscode.MarkdownString(`\`\`\`r\n${obj.str}\n\`\`\``);
                items.push(item);
            });
        }

        if (
            trigger === undefined ||
            trigger === '[' ||
            trigger === ',' ||
            trigger === '"' ||
            trigger === "'"
        ) {
            items.push(...getBracketCompletionItems(document, position, token, activeSession));
        }

        if (trigger === undefined || trigger === '(' || trigger === ',') {
            let cache = this.pipelineSources.get(document);
            if (!cache) {
                cache = new PipelineSourceCache();
                this.pipelineSources.set(document, cache);
            }
            items.push(
                ...(await getPipelineCompletionItems(
                    document,
                    position,
                    token,
                    activeSession,
                    codeStartLine,
                    cache,
                )),
            );
        }

        for (const item of items) {
            item.range = range;
        }
        return token.isCancellationRequested ||
            document.isClosed ||
            activeSession.workspaceUnavailable ||
            activeSession.workspaceData.revision !== revision ||
            document.version !== version ||
            session.sessionForDocument(document.uri) !== activeSession
            ? []
            : items;
    }
}

const reserved =
    /^(if|else|repeat|while|function|for|in|next|break|TRUE|FALSE|NULL|Inf|NaN|NA|NA_(integer|real|complex|character)_)$/;

function rName(name: string): string {
    return /^(?:\p{L}|\.(?![0-9]))[\p{L}\p{N}._]*$/u.test(name) && !reserved.test(name)
        ? name
        : ToRStringLiteral(name, '`');
}

interface RObjectElement {
    name: string;
    type: string;
    str: string;
}

function getCompletionItemsFromElements(
    elements: RObjectElement[],
    detail: string,
): vscode.CompletionItem[] {
    const width = String(elements.length).length;
    return elements.map(({ name, type, str }, index) => {
        const callable = ['closure', 'builtin', 'special'].includes(type);
        const kind =
            type === 'unknown'
                ? vscode.CompletionItemKind.Text
                : callable
                  ? vscode.CompletionItemKind.Method
                  : vscode.CompletionItemKind.Field;
        const item = new vscode.CompletionItem(name, kind);
        item.detail = detail;
        item.insertText = rName(name);
        if (type !== 'unknown' && str) {
            item.documentation = new vscode.MarkdownString().appendCodeblock(str, 'r');
        }
        item.sortText = '~' + String(index).padStart(width, '0');
        return item;
    });
}

function getCompletionItems(
    names: string[] | string,
    kind: vscode.CompletionItemKind,
    detail: string,
    documentation: vscode.MarkdownString,
    quoteNames = false,
): vscode.CompletionItem[] {
    // jsonlite unboxes a single name in a workspace snapshot.
    const entries = typeof names === 'string' ? [names] : names;
    const width = String(entries.length).length;
    return entries.filter(Boolean).map((name, index) => {
        const item = new vscode.CompletionItem(name, kind);
        item.detail = detail;
        item.documentation = documentation;
        if (quoteNames) {
            item.insertText = rName(name);
        }
        item.sortText = '~' + String(index).padStart(width, '0');
        return item;
    });
}

function getBracketCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    activeSession: session.Session,
): vscode.CompletionItem[] {
    const items: vscode.CompletionItem[] = [];
    let range: vscode.Range | undefined = new vscode.Range(
        new vscode.Position(position.line, 0),
        position,
    );
    let expectOpenBrackets = 0;
    let symbol: string | undefined = undefined;

    while (range) {
        if (token.isCancellationRequested) {
            return [];
        }
        const text = document.getText(range);
        for (let i = text.length - 1; i >= 0; i -= 1) {
            const chr = text.charAt(i);
            if (chr === ']') {
                expectOpenBrackets += 1;
            } else if (chr === '[') {
                if (expectOpenBrackets === 0) {
                    const symbolPosition = new vscode.Position(range.start.line, i - 1);
                    const symbolRange = document.getWordRangeAtPosition(symbolPosition);
                    symbol = document.getText(symbolRange);
                    range = undefined;
                    break;
                } else {
                    expectOpenBrackets -= 1;
                }
            }
        }
        if (range?.start?.line !== undefined && range.start.line > 0) {
            range = document.lineAt(range.start.line - 1).range; // check previous line
        } else {
            range = undefined;
        }
    }

    if (!token.isCancellationRequested && symbol !== undefined) {
        const obj = activeSession.workspaceData.globalenv[symbol];
        if (obj !== undefined && obj.names !== undefined) {
            const doc = new vscode.MarkdownString('Element of `' + symbol + '`');
            items.push(
                ...getCompletionItems(
                    obj.names,
                    vscode.CompletionItemKind.Variable,
                    '[session]',
                    doc,
                ),
            );
        }
    }
    return items;
}

async function getPipelineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    activeSession: session.Session,
    startLine: number,
    cache: PipelineSourceCache,
): Promise<vscode.CompletionItem[]> {
    const items: vscode.CompletionItem[] = [];
    if (token.isCancellationRequested) {
        return items;
    }
    const version = document.version;
    const text = document.getText(new vscode.Range(new vscode.Position(startLine, 0), position));
    const symbol = await cache.resolve(
        text,
        () => token.isCancellationRequested || document.version !== version,
    );

    if (!token.isCancellationRequested && document.version === version && symbol !== undefined) {
        const obj = activeSession.workspaceData.globalenv[symbol];
        if (obj !== undefined && obj.names !== undefined) {
            const doc = new vscode.MarkdownString('Element of `' + symbol + '`');
            items.push(
                ...getCompletionItems(
                    obj.names,
                    vscode.CompletionItemKind.Variable,
                    '[session]',
                    doc,
                    true,
                ),
            );
        }
    }
    return items;
}
