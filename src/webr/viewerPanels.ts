import * as vscode from 'vscode';
import {
    type JdvPathStep,
    TreeAdapter,
    cellOpenParams,
    gridColumnDefs,
    parseDescriptor,
} from '../jdvAdapter';
import { fetchGridPage } from '../jdvGrid';
import { listViewerDocument, tableViewerDocument } from '../viewerDocument';
import type { Inspect } from '../interactive/jdvTable';

let nextDocument = 0;

/** Show the same grid and list documents as native jdv, with requests routed to a worker-held value. */
export async function openWebRViewer(
    extension: vscode.Uri,
    inspect: Inspect,
    data: Record<string, unknown>,
    path: JdvPathStep[],
    title: string,
    onPanel?: (panel: vscode.WebviewPanel) => void,
    ownsRoot = false,
): Promise<vscode.WebviewPanel | undefined> {
    const column = vscode.workspace
        .getConfiguration('r')
        .get<Record<string, string>>('session.viewers.viewColumn')?.view;
    if (column === 'Disable') {
        if (ownsRoot) {
            await inspect({ method: 'jdv_handle_close', params: { handle_id: data.handleId } });
        }
        return;
    }
    const handle = path.length
        ? await inspect({
              method: 'webr_handle_open',
              params: { handle_id: data.handleId, path },
          })
        : data;
    const descriptor = parseDescriptor(
        typeof handle.descriptor === 'string' ? JSON.parse(handle.descriptor) : handle.descriptor,
    );
    const resources = vscode.Uri.joinPath(extension, 'dist', 'resources');
    const panel = vscode.window.createWebviewPanel(
        'dataview',
        title,
        {
            viewColumn: vscode.ViewColumn[(column ?? 'Two') as keyof typeof vscode.ViewColumn],
            preserveFocus: true,
        },
        { enableScripts: true, localResourceRoots: [resources], retainContextWhenHidden: true },
    );
    onPanel?.(panel);
    const webview = panel.webview;
    const documentGeneration = ++nextDocument;
    const tree = descriptor.kind === 'tree' ? new TreeAdapter(descriptor, title) : undefined;
    const resource = (file: string) =>
        webview.asWebviewUri(vscode.Uri.joinPath(resources, file)).toString();
    const reply = (message: string, requestId: unknown, fields: Record<string, unknown>) =>
        webview.postMessage({ message, documentGeneration, requestId, ...fields });
    const query = async (method: string, params: Record<string, unknown>) => {
        const { view: _view, generation: _generation, ...args } = params;
        // jdv's R API interprets an empty list as an object. Omit an empty sort array.
        if (Array.isArray(args.sort) && !args.sort.length) {
            delete args.sort;
        }
        const result = await inspect({
            method: 'jdv_handle_request',
            params: {
                handle_id: handle.handleId,
                method,
                params: args,
            },
        });
        return JSON.parse(String(result.json)) as unknown;
    };
    const child = (steps: JdvPathStep[], name: string) =>
        openWebRViewer(extension, inspect, handle, steps, name, onPanel);
    const messages = webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
        if (
            !msg ||
            msg.documentGeneration !== documentGeneration ||
            (msg.message !== 'dataview/openCell' && typeof msg.requestId !== 'number')
        ) {
            return;
        }
        const id = msg.requestId;
        try {
            if (msg.message === 'dataview/request') {
                if (msg.action !== 'init' && msg.action !== 'page') {
                    throw new Error('Unsupported webR table action.');
                }
                const result =
                    msg.action === 'init'
                        ? { columns: gridColumnDefs(descriptor), totalRows: descriptor.nrow }
                        : await fetchGridPage(descriptor, msg, query);
                await reply('dataview/response', id, { ok: true, result });
            } else if (msg.message === 'dataview/openCell') {
                const cell = cellOpenParams(descriptor, msg.sourceRow, msg.column);
                await child(cell.path as JdvPathStep[], title);
            } else if (
                tree &&
                Array.isArray(msg.path) &&
                msg.path.every((i: unknown) => Number.isSafeInteger(i) && Number(i) > 0)
            ) {
                const current = msg.path as number[];
                if (msg.message === 'listview/page') {
                    const page = await query(
                        'object/children',
                        tree.childrenParams(current, Number(msg.start)),
                    );
                    await reply('listview/page', id, { ...tree.children(current, page) });
                } else if (msg.message === 'listview/view' || msg.message === 'listview/navigate') {
                    const action =
                        msg.message === 'listview/view'
                            ? tree.open(current, Number(msg.index))
                            : undefined;
                    const navigation =
                        action?.kind === 'object'
                            ? undefined
                            : (action?.navigation ?? tree.navigation(current));
                    if (action?.kind === 'object') {
                        await child(action.params.path as JdvPathStep[], action.title);
                    }
                    if (navigation) {
                        panel.title = navigation.title;
                    }
                    await reply('listview/navigation', id, { navigation });
                }
            }
        } catch (e) {
            const error = e instanceof Error ? e.message : String(e);
            if (msg.message === 'dataview/openCell') {
                await reply('viewer/openFailed', id, { error });
            } else {
                await reply(
                    msg.message === 'dataview/request'
                        ? 'dataview/response'
                        : msg.message === 'listview/page'
                          ? 'listview/page'
                          : 'listview/navigation',
                    id,
                    { ok: false, error },
                );
            }
        }
    });
    panel.onDidDispose(() => {
        messages.dispose();
        if (path.length || ownsRoot) {
            void inspect({
                method: 'jdv_handle_close',
                params: { handle_id: handle.handleId },
            }).catch(() => undefined);
        }
    });
    const html = tree
        ? listViewerDocument(
              title,
              documentGeneration,
              resource('codicon.css'),
              tree.navigation([]),
          )
        : tableViewerDocument(
              title,
              documentGeneration,
              resource('codicon.css'),
              resource('ag-grid-community.min.noStyle.js'),
              vscode.workspace.getConfiguration('r').get<number>('session.data.pageSize', 0),
          );
    const nonce = crypto.randomUUID();
    webview.html = html
        .replace(
            '<head>',
            `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src data: ${webview.cspSource}">`,
        )
        .replaceAll('<script', `<script nonce="${nonce}"`);
    return panel;
}
