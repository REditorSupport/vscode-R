/// <reference lib="dom" />

import { createInlineTable, InlineTable, InlineTableState, inlineTableStyle } from './inlineTable';
import {
    createListViewer,
    ListViewer,
    ListViewNavigation,
    ListViewPage,
    ListViewReply,
    listViewerStyle,
} from '../listViewer';
import { toolbarButton as button, toolbarStyle } from './rendererToolbar';
import { PlotImage } from './plotImage';

interface OutputItem {
    id: string;
    json(): Record<string, unknown>;
}
interface RendererContext {
    postMessage(message: unknown): void;
    onDidReceiveMessage(listener: (message: Record<string, unknown>) => void): { dispose(): void };
}

export function activate(context: RendererContext): {
    renderOutputItem(item: OutputItem, element: HTMLElement): void;
    disposeOutputItem(id?: string): void;
} {
    interface OutputState {
        element: HTMLElement;
        data: Record<string, unknown>;
        table?: InlineTable;
        list?: ListViewer;
        saveRequest?: number;
        saveButton?: HTMLButtonElement;
        savePlot?(format: string): void;
        updatePlotPaging?(): void;
        updatePlot?(data: Record<string, unknown>): void;
        dispose?(): void;
    }
    const outputs = new Map<string, OutputState>();
    const tables = new Map<string, InlineTableState>();
    // Output IDs change on replaceOutput. Keep local choices until the host has
    // persisted them, and while browsing a saved notebook without a live host.
    const choices = new Map<
        string,
        { tableView?: string; listView?: string; selectedPlot?: string }
    >();
    const remember = (
        key: string,
        value: { tableView?: string; listView?: string; selectedPlot?: string },
    ): void => {
        choices.delete(key);
        choices.set(key, value);
        while (choices.size > 1000) {
            choices.delete(choices.keys().next().value as string);
        }
    };
    let requestId = 0;
    const send = (
        item: OutputItem,
        data: Record<string, unknown>,
        action: string,
        extra: Record<string, unknown> = {},
    ): void => {
        context.postMessage({
            outputId: item.id,
            displayId: data.displayId,
            generation: data.generation,
            action,
            ...extra,
        });
    };
    const connectionHint = (data: Record<string, unknown>): string =>
        data.connected === false
            ? 'Reconnect to use live controls'
            : data.running === false
              ? 'R has stopped · saved output is still available'
              : data.archived === true
                ? 'Previous R process · run the code again for live controls'
                : '';
    context.onDidReceiveMessage((message) => {
        const output = outputs.get(String(message.outputId));
        if (!output) {
            return;
        }
        const status = output.element.querySelector('[data-status]');
        if (message.action === 'page') {
            output.table?.reply(message);
        } else if (['listPage', 'listNavigate', 'listItem'].includes(String(message.action))) {
            output.list?.reply({
                ...(message.result as ListViewReply),
                requestId: Number(message.requestId),
                error: typeof message.error === 'string' ? message.error : undefined,
            });
        } else if (message.action === 'saveAs') {
            if (message.requestId !== output.saveRequest || output.saveRequest === undefined) {
                return;
            }
            output.saveRequest = undefined;
            if (output.saveButton) {
                output.saveButton.disabled = output.data.connected === false;
                output.saveButton.focus({ preventScroll: true });
            }
            output.updatePlotPaging?.();
            if (message.error && status) {
                status.textContent =
                    typeof message.error === 'string'
                        ? message.error
                        : JSON.stringify(message.error);
            } else if (typeof message.result === 'string') {
                output.savePlot?.(message.result);
            }
        } else if (message.error && status) {
            status.textContent =
                typeof message.error === 'string' ? message.error : JSON.stringify(message.error);
        }
    });
    return {
        renderOutputItem(item, element) {
            const data = item.json();
            const previous = outputs.get(item.id);
            if (
                previous?.updatePlot &&
                previous.element === element &&
                data.kind === 'plot' &&
                previous.data.displayId === data.displayId &&
                previous.data.generation === data.generation
            ) {
                previous.updatePlot(data);
                return;
            }
            outputs.get(item.id)?.dispose?.();
            element.replaceChildren();
            const choiceKey = `${typeof data.generation === 'string' ? data.generation : ''}:${typeof data.displayId === 'string' ? data.displayId : item.id}`;
            const choice = choices.get(choiceKey);
            const connected = data.connected !== false;
            const live = connected && data.archived !== true && data.running !== false;
            element.classList.add('r-interactive-output');
            element.style.cssText =
                'color:var(--vscode-editor-foreground);font-family:var(--vscode-font-family)';
            const style = document.createElement('style');
            style.textContent =
                toolbarStyle +
                inlineTableStyle +
                listViewerStyle +
                `
.r-interactive-output .r-list-viewer .arrow{display:inline-block;width:8px;height:8px;margin:4px}
.r-interactive-output .r-list-viewer .codicon-chevron-right{display:inline-block;width:6px;height:6px;border-top:1px solid currentColor;border-right:1px solid currentColor;transform:rotate(45deg);margin:4px}
.r-interactive-output .r-list-viewer details[open] > summary > .arrow{transform:rotate(135deg)}
.r-interactive-output .r-list-viewer .codicon-open-preview::before{content:'↗'}
.r-interactive-output .r-list-viewer .str{overflow-wrap:anywhere;min-width:0}
.r-interactive-output .r-list-viewer .label{min-width:64px}
`;
            element.append(style);
            const state: OutputState = { element, data: { ...data } };
            outputs.set(item.id, state);
            const toolbar = document.createElement('div');
            toolbar.className = 'r-interactive-toolbar';
            toolbar.setAttribute('role', 'group');
            toolbar.setAttribute('aria-label', 'Output actions');
            const status = document.createElement('span');
            status.dataset.status = '';
            status.setAttribute('role', 'status');
            status.setAttribute('aria-live', 'polite');
            if (data.kind === 'table') {
                state.table = createInlineTable(
                    element,
                    toolbar,
                    status,
                    data,
                    data.displayId ? tables.get(choiceKey) : undefined,
                    (query) => {
                        const id = ++requestId;
                        send(item, data, 'page', { ...query, requestId: id });
                        return id;
                    },
                    (table) => {
                        if (!data.displayId) {
                            return;
                        }
                        tables.delete(choiceKey);
                        tables.set(choiceKey, table);
                        while (tables.size > 32) {
                            tables.delete(tables.keys().next().value as string);
                        }
                    },
                    connectionHint(data),
                );
                const printed = document.createElement('pre');
                printed.dataset.printed = '';
                printed.style.cssText =
                    'white-space:pre;overflow:auto;max-height:460px;font-family:var(--vscode-editor-font-family,monospace);font-size:var(--vscode-editor-font-size,12px)';
                printed.textContent = typeof data.printedText === 'string' ? data.printedText : '';
                element.append(printed);
                const open = button(
                    'Open data viewer',
                    'table',
                    () => send(item, data, 'table'),
                    'Data viewer',
                );
                if (data.fullViewId || data.handleId) {
                    open.title =
                        'Open the full table without copying it. Reference edits may appear here; reopen to refresh. Sorting and filtering scan the full data.';
                }
                open.disabled = !live;
                const hasText = typeof data.printedText === 'string';
                state.data.tableView = hasText
                    ? (choice?.tableView ?? data.tableView ?? 'table')
                    : 'table';
                const showView = (): void => {
                    const text = state.data.tableView === 'text';
                    printed.hidden = !text;
                    state.table?.setTextMode(text);
                    toggle.replaceChildren(
                        ...Array.from(
                            button(
                                '',
                                text ? 'table' : 'text',
                                () => undefined,
                                text ? 'Table' : 'Text',
                            ).childNodes,
                        ),
                    );
                    toggle.title = text ? 'Show table preview' : 'Show R printed output';
                    toggle.setAttribute('aria-label', toggle.title);
                    toggle.disabled = !hasText;
                    if (!hasText) {
                        toggle.title = data.printError
                            ? `R printout unavailable: ${typeof data.printError === 'string' ? data.printError : JSON.stringify(data.printError)}`
                            : 'Printed output unavailable. Run the code in a session started with the current extension.';
                    }
                };
                const toggle = button(
                    'Show R printed output',
                    'text',
                    () => {
                        state.data.tableView = state.data.tableView === 'text' ? 'table' : 'text';
                        remember(choiceKey, { tableView: String(state.data.tableView) });
                        send(item, data, 'tableView', { mode: state.data.tableView });
                        showView();
                    },
                    'Text',
                );
                toolbar.prepend(toggle);
                if (!data.panel) {
                    toolbar.prepend(open);
                }
                showView();
                state.dispose = () => {
                    state.table?.dispose();
                    open.onclick = null;
                    toggle.onclick = null;
                };
            } else if (data.kind === 'list') {
                const tree = document.createElement('div');
                tree.className = 'r-list-viewer';
                tree.dataset.list = '';
                tree.style.cssText =
                    'display:flex;flex-direction:column;max-height:460px;overflow:hidden';
                const navigation = document.createElement('div');
                navigation.className = 'navigation';
                const back = button('Back', 'previous', () => undefined);
                back.classList.add('back');
                const breadcrumbs = document.createElement('nav');
                breadcrumbs.className = 'breadcrumbs';
                breadcrumbs.setAttribute('aria-label', 'Object path');
                navigation.append(back, breadcrumbs);
                const navigationStatus = document.createElement('div');
                navigationStatus.className = 'navigation-status';
                navigationStatus.setAttribute('role', 'status');
                const list = document.createElement('div');
                list.className = 'list';
                const reset = button('Reset list view', 'reset', () => undefined, 'Reset');
                reset.title =
                    'Return to the initial list, collapse expanded rows, and clear navigation history';
                tree.append(navigation, navigationStatus, list);
                element.append(tree);
                const initial = (data.navigation as ListViewNavigation) ?? {
                    title: 'List',
                    path: [],
                    breadcrumbs: [{ label: 'List', path: [] }],
                };
                state.list = createListViewer(
                    { root: tree, list, back, reset, breadcrumbs, navigationStatus },
                    initial,
                    (message) => {
                        const id = ++requestId;
                        const action =
                            message.message === 'listview/page'
                                ? 'listPage'
                                : message.message === 'listview/navigate'
                                  ? 'listNavigate'
                                  : 'listItem';
                        send(item, data, action, {
                            path: message.path,
                            index: message.index,
                            start: message.start,
                            requestId: id,
                        });
                        return id;
                    },
                    Array.isArray(data.children) ? (data as unknown as ListViewPage) : undefined,
                    live,
                );
                const printed = document.createElement('pre');
                printed.dataset.printed = '';
                printed.style.cssText =
                    'white-space:pre;overflow:auto;max-height:460px;font-family:var(--vscode-editor-font-family,monospace);font-size:var(--vscode-editor-font-size,12px)';
                printed.textContent = typeof data.printedText === 'string' ? data.printedText : '';
                element.append(printed);
                const open = button(
                    'Open list viewer',
                    'list',
                    () => send(item, data, 'list', { path: state.list?.navigation().path }),
                    'List viewer',
                );
                open.disabled = !live;
                const hasText = typeof data.printedText === 'string';
                let text = hasText && (choice?.listView ?? data.listView) === 'text';
                const showView = (): void => {
                    tree.hidden = text;
                    printed.hidden = !text;
                    toggle.replaceChildren(
                        ...Array.from(
                            button(
                                '',
                                text ? 'list' : 'text',
                                () => undefined,
                                text ? 'List' : 'Text',
                            ).childNodes,
                        ),
                    );
                    toggle.title = text ? 'Show list preview' : 'Show R printed output';
                    toggle.setAttribute('aria-label', toggle.title);
                    toggle.disabled = !hasText;
                    if (!hasText) {
                        toggle.title = data.printError
                            ? `R printout unavailable: ${typeof data.printError === 'string' ? data.printError : JSON.stringify(data.printError)}`
                            : 'Printed output unavailable';
                    }
                };
                const toggle = button(
                    'Show R printed output',
                    'text',
                    () => {
                        text = !text;
                        remember(choiceKey, { listView: text ? 'text' : 'list' });
                        send(item, data, 'listView', { mode: text ? 'text' : 'list' });
                        showView();
                    },
                    'Text',
                );
                if (!data.panel) {
                    toolbar.append(open);
                }
                toolbar.append(toggle, reset);
                status.textContent = connectionHint(data);
                showView();
                state.dispose = () => {
                    state.list?.dispose();
                    open.onclick = null;
                    toggle.onclick = null;
                };
            } else if (data.kind === 'plot') {
                let pages = (
                    Array.isArray(data.pages) && data.pages.length ? data.pages : [data]
                ) as Record<string, unknown>[];
                const selected = choice?.selectedPlot ?? data.selectedPlot;
                let index = pages.findIndex((page) => page.displayId === selected);
                if (index < 0) {
                    index = pages.length - 1;
                }
                const current = (): Record<string, unknown> => ({
                    ...pages[index],
                    generation: state.data.generation,
                });
                const viewport = document.createElement('div');
                element.append(viewport);
                const image = new PlotImage(viewport, (error) => {
                    status.textContent = error
                        ? 'Could not load this plot. Reconnect to the session and try again.'
                        : connectionHint(state.data);
                });
                const pngReady = (): boolean => image.ready();
                const savePng = (): void => {
                    const loaded = image.image!;
                    const canvas = document.createElement('canvas');
                    canvas.width = loaded.naturalWidth;
                    canvas.height = loaded.naturalHeight;
                    const ctx = canvas.getContext('2d');
                    try {
                        if (!ctx) {
                            throw new Error('Canvas unavailable');
                        }
                        ctx.drawImage(loaded, 0, 0);
                        send(item, current(), 'savePng', { image: canvas.toDataURL('image/png') });
                    } catch {
                        status.textContent = 'Open the plot to export this image.';
                    }
                };
                // The host's native picker does not resize or scroll the notebook output.
                const save = button(
                    'Save plot as',
                    'save',
                    () => {
                        state.saveRequest = ++requestId;
                        save.disabled = true;
                        state.updatePlotPaging?.();
                        send(item, current(), 'saveAs', {
                            requestId: state.saveRequest,
                            pngReady: pngReady(),
                        });
                    },
                    'Save…',
                );
                save.disabled = !connected;
                save.setAttribute('aria-haspopup', 'dialog');
                state.saveButton = save;
                state.savePlot = (format) => {
                    if (state.data.connected === false) {
                        return;
                    }
                    if (format === 'svg') {
                        send(item, current(), 'save');
                    } else if (format === 'png' && pngReady()) {
                        savePng();
                    }
                };
                const open = button('Open plot', 'open', () => send(item, current(), 'plot'));
                open.disabled = !connected;
                const fit = button(
                    'Fit R device to cell width',
                    'fit',
                    () =>
                        send(item, current(), 'resize', {
                            width: Math.round(element.clientWidth),
                            height: 600,
                        }),
                    'Fit R device',
                );
                const previous = button('Previous plot', 'previous', () => select(index - 1), '');
                const next = button('Next plot', 'next', () => select(index + 1), '');
                const counter = document.createElement('span');
                counter.dataset.plotPage = '';
                counter.setAttribute('aria-live', 'polite');
                state.updatePlotPaging = () => {
                    previous.disabled = state.saveRequest !== undefined || index === 0;
                    next.disabled = state.saveRequest !== undefined || index === pages.length - 1;
                    counter.textContent = `Plot ${index + 1} of ${pages.length}`;
                    fit.disabled =
                        state.data.connected === false ||
                        state.data.archived === true ||
                        state.data.running === false ||
                        pages[index].resizable === false;
                    fit.hidden = pages[index].resizable === false;
                    previous.hidden = counter.hidden = next.hidden = pages.length < 2;
                };
                const showPlot = (): void => {
                    image.update(
                        pages[index],
                        pages.length > 1 ? `R plot ${index + 1} of ${pages.length}` : 'R plot',
                    );
                    state.updatePlotPaging?.();
                };
                const select = (page: number): void => {
                    if (state.saveRequest !== undefined || page < 0 || page >= pages.length) {
                        return;
                    }
                    index = page;
                    remember(choiceKey, { selectedPlot: String(pages[index].displayId) });
                    send(item, state.data, 'plotPage', { selectedPlot: pages[index].displayId });
                    status.textContent = connectionHint(state.data);
                    showPlot();
                };
                state.updatePlot = (updated) => {
                    // A pending format picker belongs to the preceding snapshot.
                    state.saveRequest = undefined;
                    state.data = { ...updated };
                    pages = (
                        Array.isArray(updated.pages) && updated.pages.length
                            ? updated.pages
                            : [updated]
                    ) as Record<string, unknown>[];
                    const selected = choices.get(choiceKey)?.selectedPlot ?? updated.selectedPlot;
                    index = pages.findIndex((page) => page.displayId === selected);
                    if (index < 0) {
                        index = pages.length - 1;
                    }
                    open.disabled = save.disabled = updated.connected === false;
                    status.textContent = connectionHint(updated);
                    showPlot();
                };
                state.dispose = () => {
                    for (const control of [save, open, fit, previous, next]) {
                        control.onclick = null;
                    }
                    image.dispose();
                };
                toolbar.append(previous, counter, next);
                toolbar.append(open, save, fit);
                showPlot();
            } else if (data.kind === 'html' || data.kind === 'htmlText') {
                const iframe = document.createElement('iframe');
                iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-downloads');
                iframe.style.cssText = 'width:100%;height:500px;border:0;background:white';
                if (data.kind === 'html') {
                    if (typeof data.url === 'string' && data.url) {
                        iframe.src = data.url;
                    } else {
                        iframe.srcdoc =
                            '<p>Reconnect to view this widget, or use the portable HTML export.</p>';
                    }
                } else {
                    iframe.srcdoc = String(data.text);
                }
                element.append(iframe);
                if (!data.inlineOnly) {
                    toolbar.append(button('Open viewer', 'open', () => send(item, data, 'open')));
                }
            } else if (data.kind === 'url') {
                const label = document.createElement('span');
                label.textContent = typeof data.url === 'string' ? data.url : '';
                element.append(label);
                toolbar.append(button('Open application', 'open', () => send(item, data, 'open')));
            } else {
                const pre = document.createElement('pre');
                pre.textContent = JSON.stringify(data, null, 2);
                element.append(pre);
            }
            toolbar.append(status);
            if (!toolbar.parentElement) {
                element.append(toolbar);
            }

            if (!['table', 'list'].includes(String(data.kind))) {
                status.textContent = [status.textContent, connectionHint(data)]
                    .filter(Boolean)
                    .join(' · ');
                if (!connected && data.kind !== 'plot') {
                    toolbar.querySelectorAll('button').forEach((control) => {
                        control.disabled = true;
                    });
                }
            }
        },
        disposeOutputItem(id) {
            if (id) {
                outputs.get(id)?.dispose?.();
                outputs.delete(id);
            } else {
                outputs.forEach((state) => state.dispose?.());
                outputs.clear();
                tables.clear();
            }
        },
    };
}
