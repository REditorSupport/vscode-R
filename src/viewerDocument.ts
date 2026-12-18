import { getListViewerScript, listViewerStyle, type ListViewNavigation } from './listViewer';
import { getDataViewerScript, getDataViewerStyle, getDataViewerToolbarHtml } from './dataViewer';
import { getFollowScript } from './viewerFollow';
import type { JdvTracking } from './jdvAdapter';
import {
    getDataViewerColumnPanelHtml,
    getDataViewerColumnPanelScript,
    getDataViewerColumnPanelStyle,
} from './dataViewerColumnPanel';
import { getViewerSessionScript } from './viewerSession';

function escapeHtml(text: string): string {
    const map: Record<string, string> = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    };
    return text.replace(/[&<>"']/g, (c) => map[c]);
}

export function tableViewerDocument(
    title: string,
    documentGeneration: number,
    codicons: string,
    gridScript: string,
    pageSize: number,
    sessionHtml = '',
    refreshable = false,
    tracking?: JdvTracking,
): string {
    return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    <link rel="stylesheet" href="${codicons}">
    <style media="only screen">
    html, body {
        height: 100%;
        width: 100%;
        margin: 0;
        box-sizing: border-box;
        -webkit-overflow-scrolling: touch;
    }

    html {
        position: absolute;
        top: 0;
        left: 0;
        padding: 0;
        overflow: auto;
    }

    body {
        padding: 0;
        overflow: auto;
    }

    [class*="vscode"] div.ag-root-wrapper {
        background-color: var(--vscode-editor-background);
    }

    [class*="vscode"] div.ag-header {
        background-color: var(--vscode-sideBar-background);
    }

    [class*="vscode"] div.ag-header-cell[aria-sort="ascending"], div.ag-header-cell[aria-sort="descending"] {
        color: var(--vscode-textLink-activeForeground);
    }

    [class*="vscode"] div.ag-row {
        color: var(--vscode-editor-foreground);
    }

    [class*="vscode"] .ag-row-hover {
        background-color: var(--vscode-list-hoverBackground) !important;
        color: var(--vscode-list-hoverForeground);
    }

    [class*="vscode"] .ag-row-selected {
        background-color: var(--vscode-editor-selectionBackground) !important;
        color: var(--vscode-editor-selectionForeground) !important;
    }

    [class*="vscode"] div.ag-row-even {
        border: 0px;
        background-color: var(--vscode-editor-background);
    }

    [class*="vscode"] div.ag-row-odd {
        border: 0px;
        background-color: var(--vscode-sideBar-background);
    }

    [class*="vscode"] div.ag-ltr div.ag-has-focus div.ag-cell-focus:not(div.ag-cell-range-selected) {
        border-color: var(--vscode-editorCursor-foreground);
    }

    [class*="vscode"] div.ag-menu {
        background-color: var(--vscode-notifications-background);
        color: var(--vscode-notifications-foreground);
        border-color: var(--vscode-notifications-border);
    }

    [class*="vscode"] div.ag-filter-apply-panel-button {
        background-color: var(--vscode-button-background);
        color: var(--vscode-button-foreground);
        border: 0;
        padding: 5px 10px;
        font-size: 12px;
    }

    [class*="vscode"] div.ag-picker-field-wrapper {
        background-color: var(--vscode-editor-background);
        color: var(--vscode-editor-foreground);
        border-color: var(--vscode-notificationCenter-border);
    }

    [class*="vscode"] input[class^=ag-] {
        border-color: var(--vscode-notificationCenter-border) !important;
    }

    #gridContainer {
        position: relative;
    }

    #fetchStatus {
        position: absolute;
        top: var(--fetch-status-top, 52px);
        right: 8px;
        z-index: 20;
        display: none;
        align-items: center;
        gap: 8px;
        padding: 6px 10px;
        border-radius: 4px;
        border: 1px solid var(--vscode-panel-border);
        background-color: var(--vscode-editorWidget-background);
        color: var(--vscode-editorWidget-foreground);
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
        font-size: 12px;
        max-width: min(68vw, 560px);
    }

    #fetchStatus.visible {
        display: flex;
    }

    #fetchStatus[data-state="warning"] {
        border-color: var(--vscode-inputValidation-warningBorder);
    }

    #fetchStatus[data-state="error"] {
        border-color: var(--vscode-inputValidation-errorBorder);
    }

    #fetchStatusText {
        word-break: break-word;
    }

    #fetchRetryBtn {
        display: none;
        border: 0;
        padding: 3px 8px;
        background-color: var(--vscode-button-background);
        color: var(--vscode-button-foreground);
        cursor: pointer;
        white-space: nowrap;
    }

    #fetchStatus.show-retry #fetchRetryBtn {
        display: inline-block;
    }

    #scrollPosition {
        position: absolute;
        top: 52px;
        right: 24px;
        z-index: 21;
        display: none;
        padding: 4px 8px;
        border: 1px solid var(--vscode-panel-border);
        border-radius: 4px;
        background-color: var(--vscode-editorWidget-background);
        color: var(--vscode-editorWidget-foreground);
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
        font-size: 12px;
        pointer-events: none;
        white-space: nowrap;
    }

    #scrollPosition.visible {
        display: block;
    }

    .dataview-na {
        color: var(--vscode-descriptionForeground);
        font-style: italic;
        opacity: 0.75;
    }
    ${getDataViewerColumnPanelStyle()}
    ${getDataViewerStyle()}
    </style>
    <script src="${gridScript}"></script>
    <script>
    const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage: () => {} };
    const documentGeneration = ${documentGeneration};
    let requestIdSeq = 1;
    const pending = new Map();
    let gridApi;
    ${getDataViewerColumnPanelScript()}
    ${getDataViewerScript()}
    let activeFetches = 0;
    let longFetchTimer;
    let filteredRows = 0;
    let totalRows = 0;
    let isFiltered = false;
    let sequentialKnownTotal;
    let sequentialProgress;
    let verticalScrollbar;
    let scrollbarPositionAttached = false;
    let scrollbarPressed = false;
    const LONG_FETCH_DELAY_MS = 2000;
    const rowNumberFormatter = new Intl.NumberFormat();
    function renderSequentialRowCount() {
        if (sequentialProgress) {
            const { loadedRows, totalRows, notice } = sequentialProgress;
            const complete = Number.isFinite(totalRows);
            const rowCount = document.querySelector('#viewerRowCount');
            rowCount.textContent = formatSequentialRowCount(
                complete ? totalRows : loadedRows, sequentialKnownTotal, complete
            );
            rowCount.title = notice || '';
        }
    }
    function clearLongFetchTimer() {
        if (longFetchTimer) {
            clearTimeout(longFetchTimer);
            longFetchTimer = undefined;
        }
    }

    function setFetchStatus(state, message, showRetry) {
        const statusEl = document.querySelector('#fetchStatus');
        const textEl = document.querySelector('#fetchStatusText');
        if (!statusEl || !textEl) {
            return;
        }

        if (state === 'hidden') {
            statusEl.classList.remove('visible', 'show-retry');
            statusEl.dataset.state = '';
            textEl.textContent = '';
            return;
        }

        statusEl.dataset.state = state;
        textEl.textContent = message;
        statusEl.classList.add('visible');
        statusEl.classList.toggle('show-retry', Boolean(showRetry));
    }

    function updateFetchStatusPosition() {
        const containerEl = document.querySelector('#gridContainer');
        if (!containerEl) {
            return;
        }

        const headerEl = document.querySelector('#myGrid .ag-header');
        const topOffset = headerEl
            ? Math.max(8, Math.round(headerEl.getBoundingClientRect().bottom -
                containerEl.getBoundingClientRect().top) + 8)
            : 8;
        containerEl.style.setProperty('--fetch-status-top', String(topOffset) + 'px');
    }

    function beginFetch(message) {
        activeFetches += 1;
        if (activeFetches === 1) {
            setFetchStatus('loading', message || 'Fetching data...', false);
            clearLongFetchTimer();
            longFetchTimer = setTimeout(() => {
                if (activeFetches > 0) {
                    setFetchStatus('warning', 'Still waiting for R session response. It may be busy running code.', false);
                }
            }, LONG_FETCH_DELAY_MS);
        }
    }

    function finishFetch(ok, errorMessage) {
        activeFetches = Math.max(0, activeFetches - 1);
        if (activeFetches !== 0) {
            return;
        }

        clearLongFetchTimer();
        if (ok) {
            setFetchStatus('hidden', '', false);
        } else {
            setFetchStatus('error', errorMessage || 'Failed to fetch data from R session.', true);
        }
    }

    function retryCurrentPage() {
        if (!gridApi) {
            return;
        }
        setFetchStatus('loading', 'Retrying data fetch...', false);
        if (typeof gridApi.refreshInfiniteCache === 'function') {
            gridApi.refreshInfiniteCache();
        } else if (typeof gridApi.purgeInfiniteCache === 'function') {
            gridApi.purgeInfiniteCache();
        }
    }

    function updateScrollPosition() {
        if (!scrollbarPressed || !verticalScrollbar || !gridApi) {
            return;
        }

        const positionEl = document.querySelector('#scrollPosition');
        const containerEl = document.querySelector('#gridContainer');
        if (!positionEl || !containerEl || filteredRows < 1) {
            return;
        }

        const maximumScroll =
            verticalScrollbar.scrollHeight - verticalScrollbar.clientHeight;
        const scrollRatio = maximumScroll > 0
            ? Math.max(0, Math.min(1, verticalScrollbar.scrollTop / maximumScroll))
            : 0;

        let pageStart = 0;
        let rowsInView = filteredRows;
        if (${pageSize > 0 ? 'true' : 'false'} &&
            typeof gridApi.paginationGetCurrentPage === 'function' &&
            typeof gridApi.paginationGetPageSize === 'function') {
            pageStart =
                gridApi.paginationGetCurrentPage() * gridApi.paginationGetPageSize();
            pageStart = Math.min(pageStart, Math.max(0, filteredRows - 1));
            rowsInView = Math.min(
                gridApi.paginationGetPageSize(),
                filteredRows - pageStart
            );
        }
        const currentRow = Math.min(
            filteredRows,
            pageStart + Math.round(scrollRatio * Math.max(0, rowsInView - 1)) + 1
        );
        positionEl.textContent =
            rowNumberFormatter.format(currentRow) +
            ' of ' + rowNumberFormatter.format(filteredRows);

        const scrollbarRect = verticalScrollbar.getBoundingClientRect();
        const containerRect = containerEl.getBoundingClientRect();
        const labelHeight = positionEl.offsetHeight;
        const desiredTop = scrollbarRect.top - containerRect.top +
            scrollRatio * Math.max(0, scrollbarRect.height - labelHeight);
        const maximumTop = containerRect.height - labelHeight - 8;
        positionEl.style.top =
            String(Math.max(8, Math.min(desiredTop, maximumTop))) + 'px';
    }

    function attachScrollbarPositionIndicator() {
        if (scrollbarPositionAttached) {
            return;
        }

        verticalScrollbar = document.querySelector(
            '#myGrid .ag-body-vertical-scroll-viewport'
        );
        if (!verticalScrollbar) {
            return;
        }

        scrollbarPositionAttached = true;
        verticalScrollbar.addEventListener('pointerdown', () => {
            scrollbarPressed = true;
            document.querySelector('#scrollPosition')?.classList.add('visible');
            updateScrollPosition();
        });
        verticalScrollbar.addEventListener('scroll', updateScrollPosition, {
            passive: true
        });

        const hidePosition = () => {
            scrollbarPressed = false;
            document.querySelector('#scrollPosition')?.classList.remove('visible');
        };
        window.addEventListener('pointerup', hidePosition);
        window.addEventListener('pointercancel', hidePosition);
    }

    function request(action, payload) {
        const requestId = requestIdSeq++;
        return new Promise((resolve, reject) => {
            pending.set(requestId, { resolve, reject });
            try {
                console.log('[dataview] Sending request:', action, 'with payload:', payload);
                vscode.postMessage({
                    message: 'dataview/request',
                    documentGeneration,
                    action,
                    requestId,
                    ...payload,
                });
            } catch (e) {
                console.error('[dataview] Failed to send request:', e);
                pending.delete(requestId);
                reject(e);
            }
        });
    }

    window.addEventListener('message', (event) => {
        const data = event.data;
        if (data?.message === 'dataview/rowCount' && data.documentGeneration === documentGeneration) {
            sequentialKnownTotal = data.knownTotal;
            renderSequentialRowCount();
            return;
        }
        if (!data || data.message !== 'dataview/response' ||
            data.documentGeneration !== documentGeneration) {
            return;
        }
        const entry = pending.get(data.requestId);
        if (!entry) {
            return;
        }
        pending.delete(data.requestId);
        if (data.ok) {
            entry.resolve(data.result);
        } else {
            entry.reject(new Error(data.error || 'Unknown dataview error'));
        }
    });

    function updateTheme() {
        if (gridApi) {
            gridApi.setGridOption('theme', getAgTheme());
        }
        updateFetchStatusPosition();
    }

    async function initialize() {
        beginFetch('Loading data viewer metadata...');
        let init;
        try {
            init = await request('init', {});
            finishFetch(true);
        } catch (e) {
            const initError = e instanceof Error ? e.message : String(e);
            finishFetch(false, 'Failed to initialize data viewer: ' + initError);
            throw e;
        }

        const columns = Array.isArray(init.columns) ? init.columns : [];
        filteredRows = init.totalRows;
        totalRows = init.totalRows;
        if (init.live) {
            const info = document.createElement('span');
            info.textContent = 'Full data';
            info.title = 'This view retains the full object without a copy. Reference edits may appear here. Reopen from the cell to refresh after edits. Sorting and filtering scan the full data.';
            document.querySelector('#viewerInfo').prepend(info);
        }
        if (init.sequential) {
            viewerMissingText = 'null';
            sequentialProgress = { loadedRows: 0, totalRows: null };
            sequentialKnownTotal ??= init.knownTotal;
            const info = document.createElement('span');
            info.textContent = 'Arrow stream';
            info.title = 'Rows are read from the Arrow stream as you scroll. Sorting and filtering are not available.';
            document.querySelector('#viewerInfo').prepend(info);
        }
        const bigintFields = prepareViewerColumns(columns);
        updateViewerRowCount(filteredRows, totalRows);
        let sequentialTooltips = init.headerTooltips;
        if (init.sequential) {
            renderSequentialRowCount();
            // Types are named from the descriptor until a decoded page gives the full type.
            for (const column of columns) {
                const descriptorTooltip = column.headerTooltip;
                if (typeof descriptorTooltip === 'string') {
                    column.headerTooltip = () => sequentialTooltips?.[column.field] ?? descriptorTooltip;
                }
            }
        }
        const rowIndexColumn = columns.find(column => column.field === '0');
        if (rowIndexColumn) {
            rowIndexColumn.headerValueGetter = () => isFiltered
                ? '(' + rowNumberFormatter.format(filteredRows) +
                    '/' + rowNumberFormatter.format(totalRows) + ')' : '';
        }

        const blockSize = ${pageSize > 0 ? pageSize : 500};

        const datasource = {
            getRows: async function(params) {
                beginFetch('Fetching rows from R session...');
                try {
                    const result = await request('page', {
                        startRow: params.startRow,
                        endRow: params.endRow,
                        sortModel: params.sortModel,
                        filterModel: params.filterModel,
                        // Fetch only displayed columns; wide tables otherwise cost R a lot per block.
                        columns: params.api.getAllDisplayedColumns()
                            .map(column => column.getColDef().field)
                            .filter(field => field !== '0'),
                    });
                    const nextFilteredRows = Number.isFinite(result.totalRows) ? result.totalRows : result.loadedRows;
                    const nextTotalRows = Number.isFinite(result.totalUnfiltered) ? result.totalUnfiltered : result.loadedRows;
                    const nextIsFiltered = Object.keys(params.filterModel || {}).length > 0;
                    const headerNeedsRefresh = filteredRows !== nextFilteredRows ||
                        totalRows !== nextTotalRows || isFiltered !== nextIsFiltered;
                    filteredRows = nextFilteredRows;
                    totalRows = nextTotalRows;
                    isFiltered = nextIsFiltered;
                    updateViewerRowCount(filteredRows, totalRows);
                    if (init.sequential) {
                        sequentialKnownTotal ??= result.knownTotal;
                        sequentialTooltips ??= result.headerTooltips;
                        sequentialProgress = result;
                        renderSequentialRowCount();
                    }
                    if (headerNeedsRefresh) {
                        gridApi?.refreshHeader();
                    }
                    updateScrollPosition();
                    const resolvedLastRow = Number.isFinite(result.totalRows) ? result.totalRows : result.lastRow;
                    const rows = prepareViewerRows(result.rows || [], bigintFields);
                    params.successCallback(rows, resolvedLastRow);
                    finishFetch(true);
                } catch (e) {
                    console.error('[dataview] Failed to load page', e);
                    params.failCallback();
                    const pageError = e instanceof Error ? e.message : String(e);
                    finishFetch(false, 'Failed to fetch page: ' + pageError);
                }
            }
        };

        const gridOptions = {
            ...getViewerGridOptions(${pageSize}),
            columnDefs: columns,
            rowModelType: 'infinite',
            datasource: datasource,
            cacheBlockSize: blockSize,
            onPaginationChanged: updateScrollPosition,
            onGridSizeChanged: updateFetchStatusPosition,
            onDisplayedColumnsChanged: updateFetchStatusPosition,
            onColumnVisible: function(event) {
                // Cached rows lack columns that were hidden when they were fetched.
                if (!init.sequential && (event.columns || []).some(column => column.isVisible())) {
                    event.api.purgeInfiniteCache();
                }
            },
            onFirstDataRendered: function() {
                updateFetchStatusPosition();
                attachScrollbarPositionIndicator();
            }
        };

        const gridDiv = document.querySelector('#myGrid');
        try {
            console.log('[dataview] Creating grid with options:', gridOptions);
            gridApi = window.agGrid.createGrid(gridDiv, gridOptions);
            initializeViewerToolbar();
            if (init.sequential) {
                // Arrow streams are read forward only; jdv offers no sorting or filtering.
                document.querySelector('#viewerFilters').disabled = true;
            }
            console.log('[dataview] Grid created successfully');
            updateFetchStatusPosition();
        } catch (e) {
            console.error('[dataview] Grid creation failed:', e);
            console.error('[dataview] Error stack:', e instanceof Error ? e.stack : 'N/A');
            gridDiv.textContent = 'Error: ' + (e instanceof Error ? e.message : String(e));
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        const retryBtn = document.querySelector('#fetchRetryBtn');
        if (retryBtn) {
            retryBtn.addEventListener('click', retryCurrentPage);
        }

        window.addEventListener('message', (event) => {
            const data = event.data;
            if (data && data.message === 'viewer/openFailed' &&
                data.documentGeneration === documentGeneration) {
                setFetchStatus('error', data.error || 'Unable to open this cell.', false);
            }
        });

        const refreshBtn = document.querySelector('#viewerRefresh');
        if (refreshBtn) {
            refreshBtn.addEventListener('click', () => {
                refreshBtn.disabled = true;
                setFetchStatus('loading', 'Refreshing...', false);
                vscode.postMessage({ message: 'dataview/refresh', documentGeneration });
            });
            // A successful refresh replaces this document, so only failures arrive.
            window.addEventListener('message', (event) => {
                const data = event.data;
                if (data && data.message === 'viewer/refreshFailed' &&
                    data.documentGeneration === documentGeneration) {
                    refreshBtn.disabled = false;
                    setFetchStatus('error', data.error || 'Unable to refresh.', false);
                }
            });
        }

        ${
            tracking
                ? getFollowScript(
                      tracking,
                      'viewerFollow',
                      '',
                      "setFetchStatus('error', message.error || 'Unable to change following.', false);",
                  )
                : ''
        }

        updateTheme();
        initialize().catch((e) => {
            console.error('[dataview] Initialization failed', e);
            const initError = e instanceof Error ? e.message : String(e);
            setFetchStatus('error', 'Initialization failed: ' + initError, true);
        });

        const observer = new MutationObserver(function () {
            updateTheme();
        });
        observer.observe(document.body, {
            attributes: true,
            attributeFilter: ['class'],
            childList: false,
            characterData: false
        });
    });
    </script>
</head>
<body>
    ${getDataViewerToolbarHtml(sessionHtml, refreshable, tracking !== undefined)}
    <div id="gridContainer">
        <div id="myGrid" style="height: 100%;"></div>
        ${getDataViewerColumnPanelHtml()}
        <div id="scrollPosition" role="status" aria-live="polite"></div>
        <div id="fetchStatus" data-state="" role="status" aria-live="polite">
            <span id="fetchStatusText"></span>
            <button id="fetchRetryBtn" type="button">Retry</button>
        </div>
    </div>
    <script>${getViewerSessionScript()}</script>
</body>
</html>
`;
}

export function listViewerDocument(
    title: string,
    documentGeneration: number,
    codicons: string,
    navigation?: ListViewNavigation,
    sessionHtml = '',
    refreshable = false,
    tracking?: JdvTracking,
): string {
    return `
<!doctype HTML>
<html>
<head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    <link rel="stylesheet" href="${codicons}">
    <style>
    body {
        margin: 0;
        height: 100vh;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        color: var(--vscode-foreground);
        background-color: var(--vscode-editor-background);
        font-family: var(--vscode-font-family);
        font-size: var(--vscode-font-size);
    }
    ${listViewerStyle}
    </style>
</head>
<body class="r-list-viewer">
    <div class="navigation">
        <button id="back" class="back" title="Back" aria-label="Back" disabled><span class="codicon codicon-arrow-left" aria-hidden="true"></span>Back</button>
        <nav id="breadcrumbs" class="breadcrumbs" aria-label="Object path"></nav>
        <button id="reset" class="reset" title="Reset to initial view" aria-label="Reset to initial view"><span class="codicon codicon-discard" aria-hidden="true"></span>Reset</button>
        ${refreshable ? '<button id="refresh" class="refresh" title="Rebuild this view from the current value of the R object" aria-label="Refresh"><span class="codicon codicon-refresh" aria-hidden="true"></span>Refresh</button>' : ''}
        ${tracking ? '<button id="follow" class="follow" aria-pressed="false" aria-label="Follow"><span class="codicon codicon-eye" aria-hidden="true"></span>Follow</button>' : ''}
        ${sessionHtml}
    </div>
    <div id="navigation-status" class="navigation-status" role="status"></div>
    <div id="list" class="list"></div>
    <script>
    ${getListViewerScript(
        documentGeneration,
        navigation ?? {
            title,
            path: [],
            breadcrumbs: [{ label: title, path: [] }],
        },
        refreshable,
        tracking,
    )}
    ${getViewerSessionScript()}
    </script>
</body>
</html>
`;
}
