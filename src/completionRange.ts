import type { CompletionItem, Position, Range, TextDocument } from 'vscode';

// VS Code's default word separators, except for the dot.
const dottedWord = /[^\s`~!@#$%^&*()\-=+[{\]}\\|;:'",<>/?]+/;

/**
 * The range that R completions replace in R Markdown, or `undefined` to use VS Code's default.
 *
 * Dots separate words in R Markdown, so by default accepting `is.na` after `is.` inserts
 * `is.is.na`. A word pattern for the language would also affect prose and chunks in other
 * languages, so set the range of the R completions instead.
 */
export function getRmdCompletionRange(
    document: TextDocument,
    position: Position,
): { inserting: Range; replacing: Range } | undefined {
    if (document.languageId !== 'rmd') {
        return undefined;
    }
    const replacing = document.getWordRangeAtPosition(position, dottedWord);
    // The default range can start earlier: it includes the sign of a decimal number.
    if (!replacing || document.getWordRangeAtPosition(position)?.start.isBefore(replacing.start)) {
        return undefined;
    }
    return { inserting: replacing.with({ end: position }), replacing };
}

/** Set the range of completion items that do not already have one. */
export function setDefaultCompletionRange(
    items: readonly CompletionItem[],
    range: CompletionItem['range'],
): void {
    if (!range) {
        return;
    }
    for (const item of items) {
        item.range ??= range;
    }
}
