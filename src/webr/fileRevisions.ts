import * as vscode from 'vscode';

/** Retain the revision a text editor actually saw, including across hot exit. */
export class WebRFileRevisions implements vscode.Disposable {
    // A read issued by the file service before a TextDocument opens may be a
    // background read or part of restoring a dirty backup. It is provisional
    // until a clean document opens with it, and never authorizes a dirty save.
    private readonly pendingReads = new Map<string, string>();
    private readonly versions = new Map<string, string>();
    private readonly recovered = new Set<string>();
    private readonly pendingReloads = new Map<string, { version: string; text: string }>();
    private savingState = Promise.resolve();
    private readonly closeListener: vscode.Disposable;

    constructor(
        private readonly workspaceState: vscode.Memento | undefined,
        private readonly stateKey: string,
        accepts: (uri: vscode.Uri) => boolean,
    ) {
        const saved = workspaceState?.get<unknown>(this.stateKey);
        if (Array.isArray(saved)) {
            for (const entry of saved as unknown[]) {
                if (
                    !Array.isArray(entry) ||
                    entry.length !== 2 ||
                    typeof entry[0] !== 'string' ||
                    typeof entry[1] !== 'string'
                ) {
                    continue;
                }
                const [id, version] = entry as [string, string];
                if (accepts(vscode.Uri.parse(id))) {
                    this.versions.set(id, version);
                    this.recovered.add(id);
                }
            }
        }
        this.closeListener = vscode.Disposable.from(
            vscode.workspace.onDidOpenTextDocument((doc) => {
                if (!accepts(doc.uri)) {
                    return;
                }
                const id = doc.uri.toString(),
                    pending = this.pendingReads.get(id);
                if (!doc.isDirty && pending !== undefined && !this.recovered.has(id)) {
                    void this.remember(id, pending);
                }
            }),
            vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
                if (!contentChanges.length || !accepts(document.uri)) {
                    return;
                }
                const id = document.uri.toString(),
                    reload = this.pendingReloads.get(id);
                if (reload) {
                    this.pendingReloads.delete(id);
                    if (
                        !document.isDirty &&
                        !this.recovered.has(id) &&
                        document.getText() === reload.text
                    ) {
                        void this.remember(id, reload.version);
                    }
                }
            }),
            vscode.workspace.onDidCloseTextDocument((doc) => {
                if (!accepts(doc.uri) || doc.isDirty) {
                    return;
                }
                const id = doc.uri.toString();
                this.pendingReads.delete(id);
                this.pendingReloads.delete(id);
                this.recovered.delete(id);
                void this.remember(id, undefined);
            }),
        );
    }

    /** Store only opaque revisions and file URIs in this workspace. */
    private remember(id: string, version: string | undefined): Promise<void> {
        if (this.versions.get(id) === version) {
            return this.savingState;
        }
        if (version === undefined) {
            this.versions.delete(id);
        } else {
            this.versions.set(id, version);
        }
        if (!this.workspaceState) {
            return Promise.resolve();
        }
        const saved = [...this.versions];
        this.savingState = this.savingState
            .then(async () => {
                await this.workspaceState!.update(this.stateKey, saved.length ? saved : undefined);
            })
            .catch((error: unknown) => {
                // The live editor still has its baseline. A restored dirty editor
                // lacking a persisted version will fail closed.
                console.error('Could not retain the webR file revision', error);
            });
        return this.savingState;
    }

    private dirty(id: string): boolean {
        return (
            vscode.workspace.textDocuments.some(
                (doc) => doc.isDirty && doc.uri.toString() === id,
            ) ||
            vscode.window.tabGroups.all.some((group) =>
                group.tabs.some(
                    (tab) =>
                        tab.isDirty &&
                        tab.input instanceof vscode.TabInputText &&
                        tab.input.uri.toString() === id,
                ),
            )
        );
    }

    async read(uri: vscode.Uri, bytes: Uint8Array, version: string): Promise<void> {
        const id = uri.toString();
        if (!this.dirty(id)) {
            this.pendingReads.set(id, version);
            const doc = vscode.workspace.textDocuments.find((item) => item.uri.toString() === id);
            // A read by another consumer may see newer bytes than a clean
            // editor has received. Never replace a recovered edit baseline.
            if (doc && !this.recovered.has(id)) {
                if (this.versions.get(id) !== version) {
                    const text = new TextDecoder().decode(bytes);
                    if (doc.getText() === text) {
                        await this.remember(id, version);
                    } else {
                        this.pendingReloads.set(id, { version, text });
                    }
                }
            }
        }
    }

    expected(uri: vscode.Uri): string | undefined {
        const id = uri.toString();
        const original = this.versions.get(id);
        const dirty = this.dirty(id);
        if (dirty && original === undefined) {
            throw vscode.FileSystemError.Unavailable(
                'Cannot safely overwrite this webR file because the original editor revision is unavailable. Compare with the current file or use Save As to keep your edits.',
            );
        }
        return original ?? this.pendingReads.get(id);
    }

    async wrote(uri: vscode.Uri, version: string): Promise<void> {
        const id = uri.toString();
        this.pendingReads.set(id, version);
        this.recovered.delete(id);
        await this.remember(id, version);
    }

    async forget(uri: vscode.Uri): Promise<void> {
        const id = uri.toString();
        this.pendingReads.delete(id);
        this.pendingReloads.delete(id);
        this.recovered.delete(id);
        await this.remember(id, undefined);
    }

    dispose(): void {
        this.closeListener.dispose();
        this.pendingReads.clear();
        this.pendingReloads.clear();
        this.recovered.clear();
        this.versions.clear();
    }
}
