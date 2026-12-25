'use strict';

import * as vscode from 'vscode';
import * as path from 'path';
import {
    TreeDataProvider,
    EventEmitter,
    TreeItemCollapsibleState,
    TreeItem,
    Event,
    Uri,
    window,
    ThemeIcon,
} from 'vscode';
import { runTextInTerm } from './rTerminal';
import { RpcTimeoutError } from './nativeRpc';
import { WORKSPACE_VIEW_LATE_MESSAGE } from './sessProtocol';
import {
    workspaceData,
    WorkspaceData,
    GlobalEnv,
    sessionRequest,
    activeSession,
    Session,
    executeSessionCode,
} from './session';
import { config } from './util';
import { extensionContext, globalRHelp, rWorkspace } from './extension';
import { PackageNode } from './helpViewer/treeView';

const collapsibleTypes: string[] = ['list', 'environment', 'pairlist', 'S4'];

interface WorkspaceChild {
    str: string;
    class: string;
    type: string;
    has_children: boolean;
    viewable?: boolean;
    selector?: WorkspaceSelector;
}

interface WorkspaceSelector {
    kind: 'index' | 'name' | 'slot';
    value: number | string;
}

interface WorkspaceChildPage {
    children: WorkspaceChild[];
    nextStart?: number;
}

function getFirstClass(rClass: string[] | string | undefined): string {
    return Array.isArray(rClass) ? rClass[0] : (rClass ?? '');
}

async function populatePackageNodes(): Promise<void> {
    const rootNode = globalRHelp?.treeViewWrapper.helpViewProvider.rootItem;
    if (rootNode) {
        // ensure the pkgRootNode is populated.
        await rootNode.getChildren();
        await rootNode?.pkgRootNode?.getChildren();
    }
}

function getPackageNode(name: string): PackageNode | undefined {
    const rootNode = globalRHelp?.treeViewWrapper.helpViewProvider.rootItem;
    if (rootNode) {
        return rootNode?.pkgRootNode?.children?.find((node) => node.label === name);
    }
}

export class WorkspaceDataProvider implements TreeDataProvider<TreeItem> {
    private readonly tree: vscode.TreeView<TreeItem>;
    public owner?: Session;
    private readonly attachedNamespacesRootItem: TreeItem;
    private readonly loadedNamespacesRootItem: TreeItem;
    private readonly globalEnvRootItem: TreeItem;
    private readonly childPages = new Map<string, WorkspaceChildPage>();
    private readonly childPageLoads = new Set<string>();
    private childPageGeneration = 0;
    private _onDidChangeTreeData: EventEmitter<TreeItem | undefined> = new EventEmitter();

    public readonly onDidChangeTreeData: Event<TreeItem | undefined> =
        this._onDidChangeTreeData.event;
    public data: WorkspaceData | undefined;

    public refresh(): void {
        this.owner = activeSession;
        this.data = this.owner?.workspaceUnavailable ? undefined : workspaceData;
        this.tree.description = this.owner
            ? `${this.owner.label ?? 'R'}${this.owner.pid ? ` · PID ${this.owner.pid}` : ''}`
            : undefined;
        this.tree.message =
            this.owner?.workspaceUnavailable ??
            (!this.owner
                ? 'Select an R Interactive window or attach an R terminal to inspect its workspace.'
                : undefined);
        this.childPageGeneration++;
        this.childPages.clear();
        this.childPageLoads.clear();
        this._onDidChangeTreeData.fire(undefined);
    }

    /** Values can change without changing the top-level structural metadata. */
    public invalidateChildren(owner: Session): void {
        if (this.owner !== owner) {
            return;
        }
        this.childPageGeneration++;
        this.childPages.clear();
        this.childPageLoads.clear();
        this._onDidChangeTreeData.fire(this.globalEnvRootItem);
    }

    public constructor() {
        this.attachedNamespacesRootItem = new TreeItem(
            'Attached Namespaces',
            TreeItemCollapsibleState.Collapsed,
        );
        this.attachedNamespacesRootItem.id = 'attached-namespaces';
        this.attachedNamespacesRootItem.iconPath = new ThemeIcon('library');

        this.loadedNamespacesRootItem = new TreeItem(
            'Loaded Namespaces',
            TreeItemCollapsibleState.Collapsed,
        );
        this.loadedNamespacesRootItem.id = 'loaded-namespaces';
        this.loadedNamespacesRootItem.iconPath = new ThemeIcon('package');

        this.globalEnvRootItem = new TreeItem(
            'Global Environment',
            TreeItemCollapsibleState.Expanded,
        );
        this.globalEnvRootItem.id = 'globalenv';
        this.globalEnvRootItem.iconPath = new ThemeIcon('menu');

        extensionContext.subscriptions.push(
            vscode.commands.registerCommand(PackageItem.command, async (node: PackageNode) => {
                await node.showQuickPick();
            }),
            vscode.commands.registerCommand(LoadMoreItem.command, async (node: LoadMoreItem) => {
                await this.loadMore(node.parent, node.start);
            }),
        );

        this.tree = vscode.window.createTreeView('workspaceViewer', { treeDataProvider: this });
        extensionContext.subscriptions.push(this.tree, this._onDidChangeTreeData);
        this.refresh();
    }

    public getTreeItem(element: TreeItem): TreeItem {
        return element;
    }

    public async getChildren(element?: TreeItem): Promise<TreeItem[]> {
        if (element) {
            if (this.data === undefined) {
                return [];
            }
            const pkgPrefix = 'package:';
            const data = this.data;
            const generation = this.childPageGeneration;
            if (element.id === 'attached-namespaces') {
                await populatePackageNodes();
                if (generation !== this.childPageGeneration) {
                    return [];
                }
                return data.search.map((name) => {
                    if (name.startsWith(pkgPrefix)) {
                        const pkgName = name.substring(pkgPrefix.length);
                        const pkgNode = getPackageNode(pkgName);
                        return new PackageItem(name, pkgName, pkgNode);
                    } else {
                        const item = new TreeItem(name, TreeItemCollapsibleState.None);
                        item.iconPath = new ThemeIcon('symbol-array');
                        return item;
                    }
                });
            } else if (element.id === 'loaded-namespaces') {
                await populatePackageNodes();
                if (generation !== this.childPageGeneration) {
                    return [];
                }
                const attached_packages = data.search
                    .filter((name) => name.startsWith(pkgPrefix))
                    .map((name) => name.substring(pkgPrefix.length));
                return data.loaded_namespaces.map((name) => {
                    const pkgNode = getPackageNode(name);
                    const item = new PackageItem(name, name, pkgNode);
                    if (attached_packages.includes(name)) {
                        item.description = 'attached';
                    }
                    return item;
                });
            } else if (element.id === 'globalenv') {
                return this.getGlobalEnvItems(this.data.globalenv);
            } else if (element instanceof GlobalEnvItem) {
                const page = await this.getGlobalEnvChildren(element);
                const items: TreeItem[] = page.children.map(
                    (child) =>
                        new GlobalEnvItem(
                            '',
                            child.class,
                            child.str.replace(/\s+/g, ' ').trim(),
                            child.type,
                            element.treeLevel + 1,
                            undefined,
                            child.has_children,
                            element.rootName,
                            child.selector
                                ? [...element.objectPath, child.selector]
                                : element.objectPath,
                            element.owner,
                            child.viewable,
                        ),
                );
                if (page.nextStart !== undefined) {
                    items.push(new LoadMoreItem(element, page.nextStart));
                }
                return items;
            } else {
                return [];
            }
        } else {
            const treeItems = [this.attachedNamespacesRootItem, this.loadedNamespacesRootItem];
            if (config().get<boolean>('session.watchGlobalEnvironment')) {
                treeItems.push(this.globalEnvRootItem);
            }
            return treeItems;
        }
    }

    private getGlobalEnvItems(globalenv: GlobalEnv): GlobalEnvItem[] {
        const toItem = (
            key: string,
            rClass: string,
            str: string,
            type: string,
            dim?: number[],
            hasChildren?: boolean,
        ): GlobalEnvItem => {
            return new GlobalEnvItem(
                key,
                rClass,
                str,
                type,
                TreeLevel.Parent,
                dim,
                hasChildren,
                undefined,
                undefined,
                this.owner,
            );
        };

        const items = globalenv
            ? Object.keys(globalenv).map((key) =>
                  toItem(
                      key,
                      getFirstClass(globalenv[key].class),
                      globalenv[key].str,
                      globalenv[key].type,
                      globalenv[key].dim,
                      globalenv[key].has_children,
                  ),
              )
            : [];

        function sortItems(a: GlobalEnvItem, b: GlobalEnvItem) {
            if (a.priority > b.priority) {
                return -1;
            } else if (a.priority < b.priority) {
                return 1;
            } else {
                return a.label && b.label ? a.label.localeCompare(b.label) : 0;
            }
        }

        return items.sort((a, b) => sortItems(a, b));
    }

    private getChildPageKey(element: GlobalEnvItem): string {
        return JSON.stringify([element.rootName, element.objectPath]);
    }

    private async getGlobalEnvChildren(element: GlobalEnvItem): Promise<WorkspaceChildPage> {
        if (element.owner !== this.owner) {
            return { children: [] };
        }
        const key = this.getChildPageKey(element);
        const cached = this.childPages.get(key);
        if (cached) {
            return cached;
        }

        const generation = this.childPageGeneration;
        const page = await this.requestGlobalEnvChildren(element, 1);
        if (generation === this.childPageGeneration) {
            this.childPages.set(key, page);
            return page;
        }
        return { children: [] };
    }

    private async requestGlobalEnvChildren(
        element: GlobalEnvItem,
        start: number,
    ): Promise<WorkspaceChildPage> {
        if (
            element.owner &&
            element.owner === this.owner &&
            !element.owner.workspaceUnavailable &&
            element.rootName
        ) {
            try {
                const response = (await sessionRequest(
                    {
                        method: 'workspace_children',
                        params: {
                            name: element.rootName,
                            path: element.objectPath,
                            start,
                        },
                    },
                    element.owner,
                )) as { children?: unknown; next_start?: unknown } | undefined;
                if (response && Array.isArray(response.children)) {
                    const children = response.children.filter(
                        (child): child is WorkspaceChild =>
                            typeof child === 'object' &&
                            child !== null &&
                            'str' in child &&
                            'type' in child &&
                            'has_children' in child,
                    );
                    const nextStart =
                        typeof response.next_start === 'number' ? response.next_start : undefined;
                    return { children, nextStart };
                }
            } catch {
                return { children: [] };
            }
        }

        return { children: [] };
    }

    private async loadMore(parent: GlobalEnvItem, start: number): Promise<void> {
        if (parent.owner !== this.owner || !this.data) {
            return;
        }
        const key = this.getChildPageKey(parent);
        const loadKey = `${key}:${start}`;
        if (this.childPageLoads.has(loadKey)) {
            return;
        }

        this.childPageLoads.add(loadKey);
        const generation = this.childPageGeneration;
        try {
            const current = this.childPages.get(key) ?? { children: [] };
            const next = await this.requestGlobalEnvChildren(parent, start);
            if (generation !== this.childPageGeneration) {
                return;
            }
            this.childPages.set(key, {
                children: [...current.children, ...next.children],
                nextStart: next.nextStart,
            });
            this._onDidChangeTreeData.fire(parent);
        } finally {
            if (generation === this.childPageGeneration) {
                this.childPageLoads.delete(loadKey);
            }
        }
    }
}

class PackageItem extends TreeItem {
    public static command: string = 'r.workspaceViewer.package.showQuickPick';
    declare public label?: string;
    public name: string;
    public pkgNode?: PackageNode;
    public constructor(label: string, name: string, pkgNode?: PackageNode) {
        super(label, TreeItemCollapsibleState.None);
        this.name = name;
        this.iconPath = new ThemeIcon('symbol-package');
        this.pkgNode = pkgNode;
        if (pkgNode) {
            this.tooltip = new vscode.MarkdownString(pkgNode.pkg.description);
            this.command = {
                command: PackageItem.command,
                title: 'Show Quick Pick',
                arguments: [pkgNode],
            };
        }
    }
}

class LoadMoreItem extends TreeItem {
    public static command = 'r.workspaceViewer.loadMore';

    public constructor(
        public readonly parent: GlobalEnvItem,
        public readonly start: number,
    ) {
        super('...', TreeItemCollapsibleState.None);
        this.tooltip = 'Load next 500 items';
        this.iconPath = new ThemeIcon('ellipsis');
        this.command = {
            command: LoadMoreItem.command,
            title: 'Load next 500 items',
            arguments: [this],
        };
    }
}

enum TreeLevel {
    Parent = 0,
    Scalar = 1,
}

export class GlobalEnvItem extends TreeItem {
    declare public label?: string;
    public treeLevel: number;
    public contextValue: string;
    public priority: number;
    public rootName: string;
    public objectPath: WorkspaceSelector[];

    constructor(
        label: string,
        rClass: string,
        str: string,
        type: string,
        treeLevel?: number,
        dim?: number[],
        hasChildren?: boolean,
        rootName?: string,
        objectPath?: WorkspaceSelector[],
        public readonly owner?: Session,
        viewable?: boolean,
    ) {
        super(label, GlobalEnvItem.setCollapsibleState(type, hasChildren));
        this.treeLevel = treeLevel ?? TreeLevel.Scalar;
        this.priority = dim ? 1 : 0;
        this.rootName = rootName ?? label;
        this.objectPath = objectPath ?? [];

        this.description = this.getDescription(dim, str, rClass, type);
        this.tooltip = this.getTooltip(label, rClass, treeLevel);
        this.iconPath = this.getIcon(type, dim);
        if (treeLevel === TreeLevel.Parent) {
            // View would read the variable again and show the error it raises.
            this.contextValue = type === 'unavailable' ? 'unavailableRootNode' : 'rootNode';
        } else {
            this.contextValue = viewable ? 'viewableNode' : `childNode${this.treeLevel}`;
        }
    }

    private getDescription(
        dim: number[] | undefined,
        str: string,
        rClass: string,
        type: string,
    ): string {
        if (dim && type === 'list') {
            if (dim[1] === 1) {
                return `${rClass}: ${dim[0]} obs. of ${dim[1]} variable`;
            } else {
                return `${rClass}: ${dim[0]} obs. of ${dim[1]} variables`;
            }
        } else {
            return str;
        }
    }

    private getTooltip(label: string, rClass: string, treeLevel?: number): string {
        if (treeLevel === TreeLevel.Scalar) {
            return '';
        } else {
            return `${label} (${rClass})`;
        }
    }

    private getIcon(type: string, dim?: number[]): vscode.ThemeIcon {
        let name: string;
        if (dim) {
            name = 'symbol-array';
        } else if (type === 'closure' || type === 'builtin') {
            name = 'symbol-function';
        } else if (type === '') {
            name = 'symbol-variable';
        } else {
            name = 'symbol-field';
        }
        return new ThemeIcon(name);
    }

    /* This logic has to be implemented this way to allow it to be called
    during the super constructor above. I created it to give full control
    of what elements can have have 'child' nodes os not. It can be expanded
    in the futere for more tree levels.*/
    private static setCollapsibleState(
        type: string,
        hasChildren?: boolean,
    ): vscode.TreeItemCollapsibleState {
        if (collapsibleTypes.includes(type) && hasChildren) {
            return TreeItemCollapsibleState.Collapsed;
        } else {
            return TreeItemCollapsibleState.None;
        }
    }
}

function workspaceOwner(): Session | undefined {
    return rWorkspace ? rWorkspace.owner : activeSession;
}

async function runWorkspaceCode(code: string, owner: Session | undefined): Promise<void> {
    try {
        if (owner) {
            await executeSessionCode(owner, code);
        } else {
            await runTextInTerm(code);
        }
    } catch (error) {
        void window.showWarningMessage(
            `R Workspace: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

export async function clearWorkspace(): Promise<void> {
    const owner = workspaceOwner();
    if (!owner || owner.workspaceUnavailable) {
        return;
    }
    const removeHiddenItems = config().get<boolean>('workspaceViewer.removeHiddenItems');
    if (config().get<boolean>('workspaceViewer.clearPrompt')) {
        const selection = await window.showInformationMessage(
            `Clear the workspace of “${owner.label ?? 'R'}” (PID ${owner.pid})? This cannot be reversed.`,
            'Confirm',
            'Cancel',
        );
        if (selection !== 'Confirm') {
            return;
        }
    }
    await runWorkspaceCode(
        removeHiddenItems ? 'rm(list = ls(all.names = TRUE))' : 'rm(list = ls())',
        owner,
    );
}

export async function saveWorkspace(): Promise<void> {
    const owner = workspaceOwner();
    if (!owner || owner.workspaceUnavailable) {
        return;
    }
    const uri = await window.showSaveDialog({
        defaultUri: Uri.file(path.join(owner.workingDir, 'workspace.RData')),
        filters: { RData: ['RData'] },
        title: `Save Workspace — ${owner.label ?? 'R'}`,
    });
    if (uri) {
        await runWorkspaceCode(`save.image(${JSON.stringify(uri.fsPath)})`, owner);
    }
}

export async function loadWorkspace(): Promise<void> {
    const owner = workspaceOwner();
    const uri = await window.showOpenDialog({
        defaultUri: owner?.workingDir
            ? Uri.file(owner.workingDir)
            : vscode.window.activeTextEditor?.document.uri,
        filters: { Data: ['RData'] },
        title: `Load Workspace${owner ? ` — ${owner.label ?? 'R'}` : ''}`,
    });
    if (uri?.length) {
        await runWorkspaceCode(`load(${JSON.stringify(uri[0].fsPath)})`, owner);
    }
}

export async function viewItem(node: unknown): Promise<void> {
    if (
        node instanceof GlobalEnvItem &&
        node.owner &&
        !node.owner.workspaceUnavailable &&
        node.rootName
    ) {
        if (node.owner.jdv === undefined) {
            void window.showWarningMessage(
                'R Workspace: This R Interactive session was started by an earlier version of vscode-R. Restart the session, or detach and adopt it again, to use the data viewer.',
            );
            return;
        }
        if (!node.owner.jdv) {
            void window.showWarningMessage(
                'R Workspace: A compatible jdv is unavailable in this R session. Restart or attach the session to prepare jdv.',
            );
            return;
        }
        // Ask the session directly rather than typing View() into its console:
        // R resolves the name in .GlobalEnv and lets jdv follow a root item.
        try {
            await sessionRequest(
                {
                    method: 'workspace_view',
                    params: { name: node.rootName, path: node.objectPath },
                },
                node.owner,
                { throwOnError: true },
            );
        } catch (error) {
            // A terminal session handles the request once R is idle, so a busy R
            // can still open the item after the wait ends.
            const message =
                error instanceof RpcTimeoutError
                    ? WORKSPACE_VIEW_LATE_MESSAGE
                    : error instanceof Error
                      ? error.message
                      : String(error);
            void window.showWarningMessage(`R Workspace: ${message}`);
        }
    }
}

export async function removeItem(node: unknown): Promise<void> {
    if (node instanceof GlobalEnvItem && node.owner && node.label) {
        await runWorkspaceCode(
            `rm(list = ${JSON.stringify(node.label)}, envir = .GlobalEnv)`,
            node.owner,
        );
    }
}
