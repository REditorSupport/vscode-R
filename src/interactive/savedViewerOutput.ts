import { tableDisplayValue } from './tableFormatting';

const rerun =
    'This output was saved in an older format. Run this cell again to display it in the current data viewer.';

function escape(value: string): string {
    return value.replace(/[&<>"']/g, (character) => {
        switch (character) {
            case '&':
                return '&amp;';
            case '<':
                return '&lt;';
            case '>':
                return '&gt;';
            case '"':
                return '&quot;';
            default:
                return '&#39;';
        }
    });
}

function records(value: unknown): value is Record<string, unknown>[] {
    return (
        Array.isArray(value) &&
        value.every(
            (entry: unknown) =>
                entry !== null && typeof entry === 'object' && !Array.isArray(entry),
        )
    );
}

export function migrateSavedViewerOutput(
    display: Record<string, unknown>,
): { text: string; html?: string; printed: boolean } | undefined {
    if (
        (display.kind !== 'table' && display.kind !== 'list') ||
        typeof display.handleId === 'string'
    ) {
        return undefined;
    }
    // Older versions ended a truncated table's text with a pointer to the full
    // data viewer, which a converted output can no longer open.
    const printed =
        typeof display.printedText !== 'string'
            ? undefined
            : display.kind === 'table'
              ? display.printedText.replace(
                    /(\n\[Snapshot: first [\d,]+ of [\d,]+ rows\.) Open Data viewer for the full table\.\]\n$/,
                    '$1 Run this cell again to browse the full table.]\n',
                )
              : display.printedText;
    let html: string | undefined;
    if (display.kind === 'table' && records(display.columns) && records(display.rows)) {
        const columns = display.columns.filter(
            (column): column is { field: string; headerName: string } =>
                typeof column.field === 'string' && typeof column.headerName === 'string',
        );
        if (columns.length || !display.rows.length) {
            const headers = columns
                .map(({ headerName }) => `<th>${escape(headerName)}</th>`)
                .join('');
            const body = display.rows
                .map(
                    (row, index) =>
                        `<tr>${columns
                            .map(
                                ({ field }) =>
                                    // Keep the saved value: the label can be rounded.
                                    `<td${field in row ? ` data-raw-value="${escape(JSON.stringify(row[field]) ?? 'null')}"` : ''}>${escape(tableDisplayValue(display, row, field, index))}</td>`,
                            )
                            .join('')}</tr>`,
                )
                .join('');
            const total = display.sourceRows ?? display.totalRows;
            const note =
                typeof total === 'number' && total > display.rows.length
                    ? `<caption>Saved preview: first ${display.rows.length} of ${total} rows</caption>`
                    : '';
            html = `<table>${note}<thead><tr>${headers}</tr></thead><tbody>${body}</tbody></table>`;
        }
    } else if (display.kind === 'list' && records(display.children)) {
        const children = display.children.filter(
            (child): child is { label: string; str?: string } => typeof child.label === 'string',
        );
        if (children.length || !display.children.length) {
            html = `<ul>${children
                .map(
                    (child) =>
                        `<li>${escape(child.label)}${typeof child.str === 'string' ? ' ' + escape(child.str) : ''}</li>`,
                )
                .join('')}</ul>${
                // Older versions saved one page of entries and where the next one starts.
                typeof display.next_start === 'number'
                    ? `<p>Saved preview: first ${children.length} entries. Run this cell again to see the rest.</p>`
                    : ''
            }`;
        }
    }
    if (html && printed !== undefined) {
        const text = `<pre>${escape(printed)}</pre>`;
        html =
            display.tableView === 'text' || display.listView === 'text'
                ? `${text}<details><summary>Saved data preview</summary>${html}</details>`
                : `${html}<details><summary>R printed output</summary>${text}</details>`;
    }
    return {
        text:
            printed ??
            (html ? 'Saved data preview. Run the cell again to explore the data.' : rerun),
        html,
        printed: printed !== undefined,
    };
}
