import * as vscode from 'vscode';

export function isRDocument(document: vscode.TextDocument) {
    return document.languageId === 'r';
}

function isRChunkLine(text: string) {
    return !!text.match(/^#+\s*%%/g);
}

function isChunkStartLine(text: string, isRDoc: boolean) {
    if (isRDoc) {
        return isRChunkLine(text);
    } else {
        return !!text.match(/^\s*```+\s*\{\w+\s*.*$/g);
    }
}

function fenceLength(text: string) {
    return text.match(/^\s*(`{3,})/)?.[1].length ?? 0;
}

function isChunkEndLine(text: string, isRDoc: boolean, minBackticks = 3) {
    if (isRDoc) {
        const isSectionHeader = text.match(/^#+\s*.*[-#+=*]{4,}/g);
        return isRChunkLine(text) || isSectionHeader;
    } else {
        const match = text.match(/^\s*(`{3,})\s*$/);
        return !!match && match[1].length >= minBackticks;
    }
}

function getChunkLanguage(text: string, isRDoc: boolean = false) {
    if (isRDoc) {
        return 'r';
    }
    return text.replace(/^\s*```+\s*\{(\w+)\s*.*\}\s*$/g, '$1').toLowerCase();
}

function getChunkOptions(text: string, isRDoc: boolean = false) {
    if (isRDoc) {
        return text.replace(/^#+\s*%%/g, '');
    } else {
        return text.replace(/^\s*```+\s*\{\w+\s*,?\s*(.*)\s*\}\s*$/g, '$1');
    }
}

function getChunkEval(chunkOptions: string) {
    return !chunkOptions.match(/eval\s*=\s*(F|FALSE)/g);
}

// This is for #| style chunk options
function isOptionComment(text: string) {
    return !!text.match(/^#+\|/g);
}
export function shouldDisplayChunkOptions(
    document: vscode.TextDocument,
    position: vscode.Position,
) {
    const line = document.lineAt(position).text;
    const isRDoc = isRDocument(document);
    const currentChunk = getCurrentChunk(getChunks(document), position.line);
    const withinChunk = currentChunk && isWithinChunk(currentChunk, position.line);
    if (!withinChunk) {
        return false;
    }

    const isRChunk = isRDoc
        ? true
        : getChunkLanguage(document.lineAt(currentChunk?.startLine).text, isRDoc) === 'r';

    return isRChunk && (isChunkStartLine(line, isRDoc) || isOptionComment(line));
}

export interface RMarkdownChunk {
    id: number;
    startLine: number;
    endLine: number;
    language: string | undefined;
    options: string | undefined;
    eval: boolean | undefined;
    chunkRange: vscode.Range;
    codeRange: vscode.Range;
}

const chunkCache = new WeakMap<
    vscode.TextDocument,
    { version: number; languageId: string; chunks: RMarkdownChunk[] }
>();

// Scan document and return chunk info (e.g. ID, chunk range) from all chunks
export function getChunks(document: vscode.TextDocument): RMarkdownChunk[] {
    const cached = chunkCache.get(document);
    if (cached?.version === document.version && cached.languageId === document.languageId) {
        return cached.chunks;
    }
    const lines = document.getText().split(/\r?\n/);
    const chunks: RMarkdownChunk[] = [];

    let line = 0;
    let chunkId = 0; // One-based index
    let chunkStartLine: number | undefined = undefined;
    let chunkFenceLength = 0;
    let chunkLanguage: string | undefined = undefined;
    let chunkOptions: string | undefined = undefined;
    let chunkEval: boolean | undefined = undefined;
    const isRDoc = isRDocument(document);

    const finishChunk = (endLine: number, codeEndLine: number) => {
        const startLine = chunkStartLine!;
        const codeStart =
            codeEndLine > startLine
                ? new vscode.Position(startLine + 1, 0)
                : new vscode.Position(startLine, lines[startLine].length);
        const codeEnd =
            codeEndLine > startLine
                ? new vscode.Position(codeEndLine, lines[codeEndLine].length)
                : codeStart;
        chunks.push({
            id: chunkId,
            startLine,
            endLine,
            language: chunkLanguage,
            options: chunkOptions,
            eval: chunkEval,
            chunkRange: new vscode.Range(startLine, 0, endLine, lines[endLine].length),
            codeRange: new vscode.Range(codeStart, codeEnd),
        });
        chunkStartLine = undefined;
    };

    while (line < lines.length) {
        if (chunkStartLine === undefined) {
            if (isChunkStartLine(lines[line], isRDoc)) {
                chunkId++;
                chunkStartLine = line;
                chunkFenceLength = isRDoc ? 0 : fenceLength(lines[line]);
                chunkLanguage = getChunkLanguage(lines[line], isRDoc);
                chunkOptions = getChunkOptions(lines[line], isRDoc);
                chunkEval = getChunkEval(chunkOptions);
            }
        } else {
            if (isChunkEndLine(lines[line], isRDoc, chunkFenceLength)) {
                finishChunk(isRDoc ? line - 1 : line, line - 1);
                // An R marker ends the previous chunk and starts the next one,
                // including when the marker is the document's final line.
                if (isRDoc) {
                    line--;
                }
            }
        }
        line++;
    }
    if (isRDoc && chunkStartLine !== undefined) {
        finishChunk(lines.length - 1, lines.length - 1);
    }
    chunkCache.set(document, {
        version: document.version,
        languageId: document.languageId,
        chunks,
    });
    return chunks;
}

export function getCurrentChunk(
    chunks: RMarkdownChunk[],
    line: number,
): RMarkdownChunk | undefined {
    // Case: If `chunks` is empty, return undefined
    if (chunks.length === 0) {
        return undefined;
    }

    // Case: Cursor is above first chunk, use first chunk
    if (line < chunks[0].startLine) {
        return chunks[0];
    }
    // Case: Cursor is below last chunk, return last chunk
    if (line > chunks[chunks.length - 1].endLine) {
        return chunks[chunks.length - 1];
    }
    // chunks.filter(i => line >= i.startLine)[0];
    for (const chunk of chunks) {
        // Case: Cursor is within chunk, use current chunk
        // Case: Cursor is between, use next chunk below cursor
        if (chunk.endLine >= line) {
            return chunk;
        }
    }
}

function getPreviousChunk(chunks: RMarkdownChunk[], line: number): RMarkdownChunk | undefined {
    const currentChunk = getCurrentChunk(chunks, line);
    if (!currentChunk) {
        return undefined;
    }
    if (currentChunk.id !== 1) {
        // When cursor is below the last 'chunk end line', the definition of the previous chunk is the last chunk
        const previousChunkId = currentChunk.endLine < line ? currentChunk.id : currentChunk.id - 1;
        const previousChunk = chunks.find((i) => i.id === previousChunkId);
        return previousChunk;
    } else {
        return currentChunk;
    }
}

function getNextChunk(chunks: RMarkdownChunk[], line: number): RMarkdownChunk | undefined {
    const currentChunk = getCurrentChunk(chunks, line);
    if (!currentChunk) {
        return undefined;
    }
    if (currentChunk.id !== chunks.length) {
        // When cursor is above the first 'chunk start line', the definition of the next chunk is the first chunk
        const nextChunkId = line < currentChunk.startLine ? currentChunk.id : currentChunk.id + 1;
        const nextChunk = chunks.find((i) => i.id === nextChunkId);
        return nextChunk;
    } else {
        return currentChunk;
    }
}

// Helpers
function _getChunks(): RMarkdownChunk[] {
    const textEditor = vscode.window.activeTextEditor;
    if (!textEditor) {
        return [];
    }
    return getChunks(textEditor.document);
}
function _getStartLine(): number {
    const textEditor = vscode.window.activeTextEditor;
    if (!textEditor) {
        return 0;
    }
    return textEditor.selection.start.line;
}
export function isWithinChunk(chunk: RMarkdownChunk, line: number = _getStartLine()): boolean {
    return line >= chunk.startLine && line <= chunk.endLine;
}

// VS Code can construct a Range with fractional positions, but getText cannot read it.
export function isChunkRange(range: unknown): range is vscode.Range {
    return (
        range instanceof vscode.Range &&
        Number.isInteger(range.start.line) &&
        Number.isInteger(range.start.character) &&
        Number.isInteger(range.end.line) &&
        Number.isInteger(range.end.character)
    );
}

// Keyboard shortcuts omit the arguments. CodeLens supplies an ordered list
// with one-based IDs. Never fall back to the active editor for malformed input.
function withChunks<T>(command: (chunks: RMarkdownChunk[], line: number) => T) {
    return (chunks?: RMarkdownChunk[], line = _getStartLine()) => {
        if (!Number.isInteger(line) || line < 0) {
            return;
        }
        if (chunks === undefined) {
            return command(_getChunks(), line);
        }
        if (!Array.isArray(chunks)) {
            return;
        }
        for (const [index, chunk] of chunks.entries()) {
            if (
                chunk?.id !== index + 1 ||
                !Number.isInteger(chunk.startLine) ||
                chunk.startLine < 0 ||
                !Number.isInteger(chunk.endLine) ||
                chunk.endLine < chunk.startLine ||
                !isChunkRange(chunk.codeRange)
            ) {
                return;
            }
        }
        return command(chunks, line);
    };
}

export function createChunkCommands(
    runChunksInTerm: (ranges: vscode.Range[]) => Promise<void>,
    runSource: (echo: boolean) => Promise<void>,
) {
    const runCurrentChunk = withChunks(async (chunks, line) => {
        const currentChunk = getCurrentChunk(chunks, line);
        if (currentChunk) {
            await runChunksInTerm([currentChunk.codeRange]);
        }
    });

    function runSourceWithEcho(options?: { runChunkAtCursor?: boolean }): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (options?.runChunkAtCursor === true && editor && isRDocument(editor.document)) {
            const line = editor.selection.active.line;
            const chunk = getCurrentChunk(getChunks(editor.document), line);
            if (chunk && isWithinChunk(chunk, line)) {
                return runChunksInTerm([chunk.codeRange]);
            }
        }
        return runSource(true);
    }

    const runCurrentChunkAndMove = withChunks(async (chunks, line) => {
        const currentChunk = getCurrentChunk(chunks, line);
        if (currentChunk) {
            await runChunksInTerm([currentChunk.codeRange]);
        }
        const nextChunk = getNextChunk(chunks, line);
        if (nextChunk) {
            void goToChunk(nextChunk);
        }
    });

    const runPreviousChunk = withChunks(async (chunks, line) => {
        const currentChunk = getCurrentChunk(chunks, line);
        const previousChunk = getPreviousChunk(chunks, line);

        // Case: cursor is below the last chunk, run last chunk
        if (currentChunk && line > currentChunk.endLine) {
            await runChunksInTerm([currentChunk.codeRange]);
            // Case: currentChunk is not the first chunk, so run previousChunk
        } else if (previousChunk && previousChunk !== currentChunk) {
            await runChunksInTerm([previousChunk.codeRange]);
        }
    });

    const runNextChunk = withChunks(async (chunks, line) => {
        const currentChunk = getCurrentChunk(chunks, line);
        const nextChunk = getNextChunk(chunks, line);

        // Case: currentChunk is not the last chunk, so run nextChunk
        if (nextChunk && nextChunk !== currentChunk) {
            await runChunksInTerm([nextChunk.codeRange]);
        }
    });

    const runAboveChunks = withChunks(async (chunks, line) => {
        const currentChunk = getCurrentChunk(chunks, line);
        const previousChunk = getPreviousChunk(chunks, line);
        if (!currentChunk || !previousChunk) {
            return;
        }
        const firstChunkId = 1;
        const previousChunkId = previousChunk.id;

        const codeRanges: vscode.Range[] = [];

        // Only do something if current chunk is not the first chunk
        if (currentChunk.id > 1) {
            for (let i = firstChunkId; i <= previousChunkId; i++) {
                const chunk = chunks.find((e) => e.id === i);
                if (chunk?.eval) {
                    codeRanges.push(chunk.codeRange);
                }
            }
            await runChunksInTerm(codeRanges);
        }
    });

    const runBelowChunks = withChunks(async (chunks, line) => {
        const currentChunk = getCurrentChunk(chunks, line);
        const nextChunk = getNextChunk(chunks, line);
        if (!currentChunk || !nextChunk) {
            return;
        }
        const nextChunkId = nextChunk.id;
        const lastChunkId = chunks.length;

        const codeRanges: vscode.Range[] = [];

        // Only do something if current chunk is not the last chunk
        if (currentChunk.id < lastChunkId) {
            for (let i = nextChunkId; i <= lastChunkId; i++) {
                const chunk = chunks.find((e) => e.id === i);
                if (chunk?.eval) {
                    codeRanges.push(chunk.codeRange);
                }
            }
            await runChunksInTerm(codeRanges);
        }
    });

    const runCurrentAndBelowChunks = withChunks(async (chunks, line) => {
        const currentChunk = getCurrentChunk(chunks, line);
        if (!currentChunk) {
            return;
        }
        const currentChunkId = currentChunk.id;
        const lastChunkId = chunks.length;

        const codeRanges: vscode.Range[] = [];

        for (let i = currentChunkId; i <= lastChunkId; i++) {
            const chunk = chunks.find((e) => e.id === i);
            if (chunk) {
                codeRanges.push(chunk.codeRange);
            }
        }
        await runChunksInTerm(codeRanges);
    });

    const runAllChunks = withChunks(async (chunks) => {
        const firstChunkId = 1;
        const lastChunkId = chunks.length;

        const codeRanges: vscode.Range[] = [];

        for (let i = firstChunkId; i <= lastChunkId; i++) {
            const chunk = chunks.find((e) => e.id === i);
            if (chunk?.eval) {
                codeRanges.push(chunk.codeRange);
            }
        }
        await runChunksInTerm(codeRanges);
    });

    return {
        runCurrentChunk,
        runSourceWithEcho,
        runCurrentChunkAndMove,
        runPreviousChunk,
        runNextChunk,
        runAboveChunks,
        runBelowChunks,
        runCurrentAndBelowChunks,
        runAllChunks,
    };
}

async function goToChunk(chunk: RMarkdownChunk) {
    // Move cursor 1 line below 'chunk start line'
    const line = chunk.startLine + 1;
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        return;
    }
    editor.selection = new vscode.Selection(line, 0, line, 0);
    await vscode.commands.executeCommand('revealLine', { lineNumber: line, at: 'center' });
}

export const goToPreviousChunk = withChunks((chunks, line) => {
    const previousChunk = getPreviousChunk(chunks, line);
    if (previousChunk) {
        void goToChunk(previousChunk);
    }
});

export const goToNextChunk = withChunks((chunks, line) => {
    const nextChunk = getNextChunk(chunks, line);
    if (nextChunk) {
        void goToChunk(nextChunk);
    }
});

export const selectCurrentChunk = withChunks((chunks, line) => {
    const editor = vscode.window.activeTextEditor;
    const currentChunk = getCurrentChunk(chunks, line);
    if (!editor || !currentChunk || !isWithinChunk(currentChunk, line)) {
        return;
    }
    // A CodeLens can outlive the lines it was generated for.
    const { startLine, endLine } = currentChunk;
    if (endLine >= editor.document.lineCount) {
        return;
    }
    editor.selection = new vscode.Selection(
        new vscode.Position(startLine, 0),
        editor.document.lineAt(endLine).range.end,
    );
});

export function getCodeLenses(
    chunks: RMarkdownChunk[],
    token: vscode.CancellationToken,
): vscode.CodeLens[] {
    const enabledCodeLens = vscode.workspace
        .getConfiguration('r')
        .get<boolean>('rmarkdown.enableCodeLens');
    if (enabledCodeLens === false) {
        return [];
    }

    // Iterate through all code chunks for getting chunk information for both CodeLens and chunk background color (set by `editor.setDecorations`)
    let codeLenses: vscode.CodeLens[] = [];
    for (const chunk of chunks) {
        const chunkRange = chunk.chunkRange;
        const line = chunk.startLine;

        // Enable/disable only CodeLens, without affecting chunk background color.
        if (chunk.language === 'r') {
            if (token.isCancellationRequested) {
                break;
            }
            codeLenses.push(
                new vscode.CodeLens(chunkRange, {
                    title: 'Run Chunk',
                    tooltip: 'Run current chunk',
                    command: 'r.runCurrentChunk',
                    arguments: [chunks, line],
                }),
                new vscode.CodeLens(chunkRange, {
                    title: 'Run Above',
                    tooltip: 'Run all chunks above',
                    command: 'r.runAboveChunks',
                    arguments: [chunks, line],
                }),
                new vscode.CodeLens(chunkRange, {
                    title: 'Run Current & Below',
                    tooltip: 'Run current and all chunks below',
                    command: 'r.runCurrentAndBelowChunks',
                    arguments: [chunks, line],
                }),
                new vscode.CodeLens(chunkRange, {
                    title: 'Run Below',
                    tooltip: 'Run all chunks below',
                    command: 'r.runBelowChunks',
                    arguments: [chunks, line],
                }),
                new vscode.CodeLens(chunkRange, {
                    title: 'Run Previous',
                    tooltip: 'Run previous chunk',
                    command: 'r.runPreviousChunk',
                    arguments: [chunks, line],
                }),
                new vscode.CodeLens(chunkRange, {
                    title: 'Run Next',
                    tooltip: 'Run next chunk',
                    command: 'r.runNextChunk',
                    arguments: [chunks, line],
                }),
                new vscode.CodeLens(chunkRange, {
                    title: 'Run All',
                    tooltip: 'Run all chunks',
                    command: 'r.runAllChunks',
                    arguments: [chunks],
                }),
                new vscode.CodeLens(chunkRange, {
                    title: 'Go Previous',
                    tooltip: 'Go to previous chunk',
                    command: 'r.goToPreviousChunk',
                    arguments: [chunks, line],
                }),
                new vscode.CodeLens(chunkRange, {
                    title: 'Go Next',
                    tooltip: 'Go to next chunk',
                    command: 'r.goToNextChunk',
                    arguments: [chunks, line],
                }),
                new vscode.CodeLens(chunkRange, {
                    title: 'Select Chunk',
                    tooltip: 'Select current chunk',
                    command: 'r.selectCurrentChunk',
                    arguments: [chunks, line],
                }),
            );
        }
    }

    // For default options, both options and sort order are based on options specified in package.json.
    // For user-specified options, both options and sort order are based on options specified in settings UI or settings.json.
    const rmdCodeLensCommands: string[] = vscode.workspace
        .getConfiguration('r')
        .get('rmarkdown.codeLensCommands', []);
    codeLenses = codeLenses
        .filter((e) => e.command && rmdCodeLensCommands.includes(e.command.command))
        .sort(function (a, b) {
            if (!a.command || !b.command) {
                return 0;
            }
            const sorted =
                rmdCodeLensCommands.indexOf(a.command.command) -
                rmdCodeLensCommands.indexOf(b.command.command);
            return sorted;
        });

    return codeLenses;
}
