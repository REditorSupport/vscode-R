import * as assert from 'assert';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { gridColumnDefs, JdvDescriptor, JsonObject, parseDescriptor } from '../../jdvAdapter';
import { fetchGridPage } from '../../jdvGrid';
import * as session from '../../session';
import * as util from '../../util';
import { mockExtensionContext } from '../common/mockvscode';

// Three rows: the logical column holds TRUE, FALSE and NA, and the display-only
// list column has its only NA in the second row.
const flag = [true, false, null];
const items = ['2 items', null, '1 item'];

const descriptor: JdvDescriptor = parseDescriptor({
    view: 'filter-regression',
    generation: 1,
    kind: 'grid',
    access: 'random',
    encoding: 'jdv-json',
    capabilities: { seek: true, known_total: true, filter: true, sort: true },
    collation: 'C',
    nrow: 3,
    ncol: 2,
    columns: [
        { position: 0, name: 'flag', type: 'boolean', sortable: true, filterable: true },
        { position: 1, name: 'items', type: 'list', sortable: false, filterable: false },
    ],
});

/** Evaluate the jdv filter nodes that the two columns can produce. */
function matches(node: JsonObject, row: number): boolean {
    const values = [flag, items];
    const value = values[node.col as number]?.[row];
    switch (node.op) {
        case 'is_true':
            return value === true;
        case 'is_false':
            return value === false;
        case 'is_na':
            return value === null;
        case 'not':
            return !matches(node.arg as JsonObject, row);
        default:
            throw new Error(`Unexpected jdv filter: ${JSON.stringify(node)}`);
    }
}

/** A `grid/rows` result for the rows that pass the filter. */
function gridRows(params: JsonObject): unknown {
    const filter = params.filter as JsonObject | undefined;
    const matching = [0, 1, 2].filter((row) => !filter || matches(filter, row));
    const offset = params.offset as number;
    const page = matching.slice(offset, offset + (params.limit as number));
    const cols = params.cols as number[] | undefined;
    const naRows = (values: unknown[]) =>
        page.flatMap((row, index) => (values[row] === null ? [index] : []));
    const columns = [
        {
            schema: descriptor.columns![0],
            data: {
                values: page.map((row) => flag[row]),
                display: page.map((row) =>
                    flag[row] === null ? 'NA' : String(flag[row]).toUpperCase(),
                ),
                na_rows: naRows(flag),
            },
        },
        {
            schema: descriptor.columns![1],
            data: {
                display: page.map((row) => items[row] ?? 'NA'),
                na_rows: naRows(items),
            },
        },
    ].filter((column) => !cols || cols.includes(column.schema.position));
    return {
        total: matching.length,
        total_unfiltered: 3,
        offset,
        limit: params.limit,
        data: { source_row: page, row_labels: null, columns },
    };
}

interface ViewerReport {
    /** Text the option picker showed before the choice. */
    initial: string;
    options: string[];
    /** Row labels rendered once the filtered rows arrived. */
    labels: string[];
    filteredRows: number;
    settled: boolean;
}

interface PageRequest {
    filterModel?: Record<string, { type?: string }>;
}

function viewerScript(action: string): string {
    return `<script>
(() => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    async function until(what, check, timeout = 10000, soft = false) {
        const deadline = Date.now() + timeout;
        for (;;) {
            const value = check();
            if (value) {
                return value;
            }
            if (Date.now() > deadline) {
                if (soft) {
                    return undefined;
                }
                throw new Error('Timed out waiting for ' + what);
            }
            await sleep(50);
        }
    }
    const fire = (element, type, bubbles = true) => {
        const box = element.getBoundingClientRect();
        element.dispatchEvent(new MouseEvent(type, {
            bubbles, cancelable: true, button: 0, view: window,
            clientX: box.left + box.width / 2, clientY: box.top + box.height / 2
        }));
    };
    const text = (element) => element.textContent.trim();
    // The pinned row-label cells identify the rendered rows.
    const renderedLabels = () => [...document.querySelectorAll(
        '#myGrid .ag-row:not(.ag-row-loading) .ag-cell[col-id="0"]'
    )]
        .map((cell) => ({
            index: Number(cell.closest('.ag-row').getAttribute('row-index')),
            label: text(cell)
        }))
        .filter((cell) => cell.label !== '')
        .sort((a, b) => a.index - b.index)
        .map((cell) => cell.label);
    const applyButton = () => document.querySelector('.ag-filter-apply-panel-apply-button');

    async function run() {
        await until('the unfiltered rows', () =>
            activeFetches === 0 && renderedLabels().length === 3);
        ${action}
    }

    run().then(
        (report) => vscode.postMessage({ type: 'viewer-report', report }),
        (error) => vscode.postMessage({ type: 'viewer-error', error: String(error && error.stack || error) })
    );
})();
</script>`;
}

/** Open a header filter, choose an operator, apply it and report the rendered rows. */
function filterScript(colId: string, option: string, expected: string[]): string {
    return viewerScript(`
        const config = ${JSON.stringify({ colId, option, expected })};
        const header = await until('the column header', () =>
            document.querySelector('#myGrid .ag-header-cell[col-id="' + config.colId + '"]'));
        const filterButton = header.querySelector('.ag-header-cell-filter-button');
        if (!filterButton) {
            throw new Error('The column header has no filter button');
        }
        // A click that does not bubble opens the filter without sorting the column.
        fire(filterButton, 'click', false);
        await until('the filter menu', applyButton);
        const picker = await until('the condition picker', () =>
            document.querySelector('.ag-filter-select .ag-picker-field-wrapper'));
        const display = picker.querySelector('.ag-picker-field-display');
        const initial = text(display);
        fire(picker, 'mousedown');
        const items = await until('the option list', () => {
            const found = [...document.querySelectorAll('.ag-select-list .ag-list-item')];
            return found.length > 0 ? found : undefined;
        });
        const options = items.map(text);
        const item = items.find((candidate) => text(candidate) === config.option);
        if (!item) {
            throw new Error('Option ' + config.option + ' is missing from: ' + options.join(', '));
        }
        // Choose the option even when it is already shown as selected.
        fire(item, 'mousedown');
        await until('the selected option', () => text(display) === config.option);
        await until('an enabled Apply button', () => !applyButton().disabled, 3000, true);
        applyButton().click();
        // Wait for the expected labels rather than a row count, which can match
        // while rows from before the filter are still rendered.
        const settled = Boolean(await until('the filtered rows', () =>
            isFiltered && activeFetches === 0 &&
            !document.querySelector('#myGrid .ag-row-loading') &&
            renderedLabels().join('\\n') === config.expected.join('\\n'), 8000, true));
        return { initial, options, labels: renderedLabels(), filteredRows, settled };
    `);
}

suite('Data viewer in a webview', () => {
    let sandbox: sinon.SinonSandbox;
    let panel: vscode.WebviewPanel | undefined;

    setup(() => {
        sandbox = sinon.createSandbox();
        const root = path.join(__dirname, '..', '..', '..');
        mockExtensionContext(root, sandbox);
        // Sets the resource directory that the viewer page loads AG Grid from.
        session.deploySessionWatcher(root);
    });

    teardown(async () => {
        panel?.dispose();
        panel = undefined;
        // deploySessionWatcher() also started the shared session watcher.
        await session.shutdownSessionWatcher();
        sandbox.restore();
    });

    /** Run the real viewer page, serving it jdv data. */
    async function runInViewer<T = ViewerReport>(script: string) {
        const root = path.join(__dirname, '..', '..', '..');
        panel = vscode.window.createWebviewPanel(
            'dataview',
            'Filter regression',
            { preserveFocus: true, viewColumn: vscode.ViewColumn.Two },
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [vscode.Uri.file(path.join(root, 'dist', 'resources'))],
            },
        );
        const webview = panel.webview;
        const pageRequests: PageRequest[] = [];
        const jdvFilters: (JsonObject | undefined)[] = [];
        let finished!: (report: T) => void;
        let failed!: (error: Error) => void;
        const report = new Promise<T>((resolve, reject) => {
            finished = resolve;
            failed = reject;
        });
        webview.onDidReceiveMessage(async (message: JsonObject) => {
            if (message.type === 'viewer-report') {
                finished(message.report as T);
                return;
            }
            if (message.type === 'viewer-error') {
                failed(new Error(String(message.error)));
                return;
            }
            if (message.message !== 'dataview/request') {
                return;
            }
            const reply = async (ok: boolean, result?: unknown, error?: string) => {
                try {
                    await webview.postMessage({
                        message: 'dataview/response',
                        documentGeneration: message.documentGeneration,
                        requestId: message.requestId,
                        ok,
                        result,
                        error,
                    });
                } catch {
                    // The panel was disposed while the request was being answered.
                }
            };
            try {
                if (message.action === 'init') {
                    await reply(true, { columns: gridColumnDefs(descriptor), totalRows: 3 });
                } else if (message.action === 'page') {
                    pageRequests.push(message as unknown as PageRequest);
                    // The production conversion turns the AG Grid filter model into the jdv filter.
                    const result = await fetchGridPage(descriptor, message, (method, params) => {
                        assert.strictEqual(method, 'grid/rows');
                        jdvFilters.push(params.filter as JsonObject | undefined);
                        return Promise.resolve(gridRows(params));
                    });
                    await reply(true, result);
                } else {
                    await reply(false, undefined, `Unsupported action: ${String(message.action)}`);
                }
            } catch (e) {
                await reply(false, undefined, e instanceof Error ? e.message : String(e));
            }
        });

        const html = session.getTableHtml(webview, 'Filter regression');
        const end = html.lastIndexOf('</body>');
        assert.ok(end >= 0, 'the viewer page ends with a body element');
        // Concatenation, not String.replace(), so "$" sequences in the script stay literal.
        webview.html = html.slice(0, end) + script + html.slice(end);

        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
                reject(new Error('The Data Viewer page did not report its result'));
            }, 30000);
        });
        try {
            return { report: await Promise.race([report, timeout]), pageRequests, jdvFilters };
        } finally {
            clearTimeout(timer);
        }
    }

    test('a focused column header exposes its R type even when the name fits', async function () {
        this.timeout(45000);
        const { report } = await runInViewer<string[]>(
            viewerScript(`
                // The test panel preserves editor focus. Send the focus event directly
                // and read the accessible description before the visual tooltip opens.
                const header = document.querySelector('#myGrid .ag-header-cell[col-id="1"]');
                header.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
                const ids = header.getAttribute('aria-describedby') || '';
                return ids.split(' ').map(id => document.getElementById(id)?.textContent);
            `),
        );
        assert.ok(report.includes(gridColumnDefs(descriptor)[1].headerTooltip!));
    });

    test('Reset view restores the configured page size and keeps row labels pinned', async function () {
        this.timeout(45000);
        sandbox.stub(util, 'config').returns({
            get: (key: string, fallback: unknown) =>
                key === 'session.data.pageSize' ? 20 : fallback,
        } as vscode.WorkspaceConfiguration);
        const { report } = await runInViewer<{ before: number; after: number; pinned: string }>(
            viewerScript(`
                gridApi.setState({ pagination: { page: 0, pageSize: 50 } });
                const before = gridApi.paginationGetPageSize();
                document.querySelector('#viewerReset').click();
                return { before, after: gridApi.paginationGetPageSize(), pinned: gridApi.getColumn('0').getPinned() };
            `),
        );
        assert.deepStrictEqual(report, { before: 50, after: 20, pinned: 'left' });
    });

    test('applies TRUE chosen first on a logical column and shows only the TRUE row', async function () {
        this.timeout(45000);
        const { report, pageRequests, jdvFilters } = await runInViewer(
            filterScript('1', 'TRUE', ['1']),
        );

        assert.notStrictEqual(
            report.initial,
            'TRUE',
            'a choice without inputs must not be preselected',
        );
        assert.ok(
            ['TRUE', 'FALSE', 'Is NA', 'Is not NA'].every((name) => report.options.includes(name)),
            `unexpected options: ${report.options.join(', ')}`,
        );
        const filtered = pageRequests.find((request) => request.filterModel?.['1']);
        assert.strictEqual(filtered?.filterModel?.['1'].type, 'true');
        assert.deepStrictEqual(jdvFilters.at(-1), { op: 'is_true', col: 0 });
        assert.strictEqual(report.settled, true, 'the filtered rows were rendered');
        assert.strictEqual(report.filteredRows, 1);
        assert.deepStrictEqual(report.labels, ['1']);
    });

    test('applies Is NA chosen first on a display-only column and shows only the NA row', async function () {
        this.timeout(45000);
        const { report, pageRequests, jdvFilters } = await runInViewer(
            filterScript('2', 'Is NA', ['2']),
        );

        assert.notStrictEqual(
            report.initial,
            'Is NA',
            'a choice without inputs must not be preselected',
        );
        const filtered = pageRequests.find((request) => request.filterModel?.['2']);
        assert.strictEqual(filtered?.filterModel?.['2'].type, 'jdvIsNa');
        assert.deepStrictEqual(jdvFilters.at(-1), { op: 'is_na', col: 1 });
        assert.strictEqual(report.settled, true, 'the filtered rows were rendered');
        assert.strictEqual(report.filteredRows, 1);
        assert.deepStrictEqual(report.labels, ['2']);
    });
});
