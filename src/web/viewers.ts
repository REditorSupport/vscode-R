import * as vscode from 'vscode';
import { DISPLAY_MIME } from '../interactive/notebook';
import {
    normalizeJdvDisplay,
    createListAdapter,
    queryJdvTablePage,
    listRequest,
    type Inspect,
} from '../interactive/jdvTable';
import type { TreeAdapter, JdvPathStep } from '../jdvAdapter';
import { openWebRViewer } from '../webr/viewerPanels';

type Data = Record<string, unknown>;
type WorkerInspect = (method: string, params: Data) => Promise<unknown>;

function object(value: unknown): Data {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Invalid R viewer response.');
    }
    return value as Data;
}
function entryPath(value: unknown): number[] {
    const path = value ?? [];
    if (!Array.isArray(path) || !path.every((index) => Number.isSafeInteger(index) && index > 0)) {
        throw new Error('Invalid R list path.');
    }
    return path as number[];
}

/** A saved cell carries its preview. Only its owning worker can service live requests. */
export class BrowserViewers implements vscode.Disposable {
    private readonly generation = crypto.randomUUID();
    private readonly panels = new Set<vscode.WebviewPanel>();
    private closed = false;

    constructor(
        private readonly extension: vscode.Uri,
        private readonly doc: vscode.NotebookDocument,
        private readonly workerInspect: WorkerInspect,
    ) {}

    private readonly adapters = new Map<string, TreeAdapter>();
    private readonly inspect: Inspect = async ({ method, params }) =>
        object(await this.workerInspect(method, params));

    public output(source: Data): vscode.NotebookCellOutput {
        const displayId = crypto.randomUUID();
        const data = {
            ...normalizeJdvDisplay(source),
            displayId,
            generation: this.generation,
            connected: true,
            ...(source.kind === 'htmlText' ? { inlineOnly: true } : {}),
        };
        const fallback =
            typeof source.printedText === 'string'
                ? source.printedText
                : source.kind === 'htmlText'
                  ? 'R HTML widget'
                  : source.kind === 'list'
                    ? 'R list'
                    : 'R table';
        return new vscode.NotebookCellOutput(
            [
                vscode.NotebookCellOutputItem.json(data, DISPLAY_MIME),
                vscode.NotebookCellOutputItem.text(fallback),
            ],
            { rDisplayId: displayId },
        );
    }

    async rendererMessage(message: Data): Promise<unknown> {
        if (this.closed || message.generation !== this.generation) {
            throw new Error(
                'This output belongs to a previous webR session. Run its cell again to use live controls.',
            );
        }
        // Only dispatch addresses present in an output from this session. R handles
        // are capability-like identifiers and must never come from renderer input.
        const output = this.doc
            .getCells()
            .flatMap((cell) => cell.outputs)
            .find((out) => out.metadata?.rDisplayId === message.displayId);
        const item = output?.items.find((value) => value.mime === DISPLAY_MIME);
        if (!item) {
            throw new Error('This webR output is no longer available.');
        }
        const data = object(JSON.parse(new TextDecoder().decode(item.data)));
        if (data.generation !== this.generation || data.displayId !== message.displayId) {
            throw new Error('This webR output is no longer connected.');
        }
        if (data.kind === 'table' && message.action === 'page') {
            return queryJdvTablePage(data, message, this.inspect);
        }
        let path: JdvPathStep[];
        let title;
        if (data.kind === 'table' && message.action === 'table') {
            path = [];
            title = 'R Data Viewer';
        } else if (data.kind === 'list') {
            const handle = String(data.handleId);
            let adapter = this.adapters.get(handle);
            if (!adapter) {
                adapter = await createListAdapter(data, this.inspect);
                this.adapters.set(handle, adapter);
                while (this.adapters.size > 64) {
                    this.adapters.delete(this.adapters.keys().next().value!);
                }
            }
            const action = await listRequest(
                adapter,
                data,
                { ...message, path: entryPath(message.path) },
                this.inspect,
            );
            if (!action.open) {
                return action.result;
            }
            ({ path, title } = action.open);
        } else {
            return;
        }
        await this.openValue(data, path, title);
    }

    async openValue(
        data: Data,
        path: JdvPathStep[],
        title: string,
        ownsRoot = false,
    ): Promise<void> {
        await openWebRViewer(
            this.extension,
            this.inspect,
            data,
            path,
            title,
            (panel) => {
                if (this.closed) {
                    panel.dispose();
                } else {
                    this.panels.add(panel);
                    panel.onDidDispose(() => this.panels.delete(panel));
                }
            },
            ownsRoot,
        );
    }

    dispose(): void {
        this.closed = true;
        for (const panel of this.panels) {
            panel.dispose();
        }
        this.panels.clear();
        this.adapters.clear();
    }
}
