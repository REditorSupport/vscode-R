import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as net from 'net';
import { createServer } from 'http';
import * as vscode from 'vscode';
import * as sinon from 'sinon';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createRequire } from 'module';
import { randomUUID } from 'crypto';
import { TestResources } from '../common/testResources';
import { FailureDiagnostics } from '../common/failureDiagnostics';
import { startProcessMonitor } from '../common/processMonitor';
import { StallSampler } from '../common/stallSampler';
import { SessionAgent } from '../../interactive/agentMain';
import { rString } from '../../interactive/backends/rCode';
import { AgentClient } from '../../interactive/client';
import { InteractiveSerializer, DISPLAY_MIME } from '../../interactive/notebook';
import { AgentConfig, SessionManifest } from '../../interactive/protocol';
import type { ExecutionRecord, SessionEvent } from '../../interactive/protocol';
import type { Transcript, TranscriptCell } from '../../interactive/transcript';
import type { NotebookOutputState } from '../../interactive/notebookOutput';
import { AssetStorageStats, exportedAssetName, readAsset } from '../../interactive/assets';
import { resolveExecutable } from '../../interactive/executable';
import { shellQuote } from '../../interactive/launcher';
import { prepareNodeWebR } from '../../webr/nodeRuntime';
import type { WebRSessionFiles } from '../../webr/sessionFiles';
import { listenLocal, localEndpoint } from '../../interactive/transport';
import type { InteractiveManager } from '../../interactive/manager';
import type { GlobalEnvItem, WorkspaceDataProvider } from '../../workspaceViewer';
import type { WorkspaceData } from '../../session';
import {
    LanguageClient,
    State,
    StreamMessageReader,
    StreamMessageWriter,
    createMessageConnection,
    DocumentOnTypeFormattingRequest,
    ErrorCodes,
    ResponseError,
} from 'vscode-languageclient/node';
import { claimControl } from '../agentClaim';

function treeTooltip(item: vscode.TreeItem): string {
    return typeof item.tooltip === 'string' ? item.tooltip : (item.tooltip?.value ?? '');
}

function documentEol(document: vscode.TextDocument): string {
    return document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
}

suite('Interactive VS Code integration', function () {
    this.timeout(60000);
    // The Windows extension host can start in the VS Code installation directory.
    const extensionRoot = path.resolve(__dirname, '../../..');
    let root: string;
    const sourceDirectories: string[] = [];
    const resources = new TestResources([
        'environment',
        'detach',
        'settings',
        'connections',
        'agents',
        'updates',
        'clients',
        'tabs',
        'final-updates',
        'final-clients',
        'settle',
        'directories',
    ] as const);
    let previousRProfile: string | undefined;
    let previousTmpdir: string | undefined;
    let previousStorage: string | undefined;
    let previousConnections: unknown;
    let agents: SessionAgent[];
    let manifests: SessionManifest[];
    let controller: vscode.NotebookController;
    let originalTabs: TabSnapshot;
    let originalLanguageClients: Set<LanguageClient>;
    suiteSetup(async () => {
        originalTabs = snapshotTabs();
        // Close the suite's tabs in one call rather than with concurrent tab-group edits.
        resources.add('tabs', 'suite tabs', () =>
            vscode.window.tabGroups.close(tabsOpenedSince(originalTabs), true),
        );
        resources.add('agents', 'suite agents', () => {
            agents?.forEach((agent, index) =>
                resources.add('agents', `agent ${index}`, () => agent.close()),
            );
        });
        resources.add(
            'settle',
            'existing post-shutdown grace',
            () => new Promise((resolve) => setTimeout(resolve, 200)),
        );
        resources.add('directories', 'source directories', () => {
            for (const directory of sourceDirectories) {
                resources.add('directories', directory, () =>
                    fs.rmSync(directory, { recursive: true, force: true }),
                );
            }
        });
        // Match R's cwd and temporary root on macOS as well as Linux. Symlinked
        // /var or /tmp paths otherwise hide languageserver's temp-file filter.
        previousTmpdir = process.env.TMPDIR;
        resources.add('environment', 'TMPDIR', () => {
            if (previousTmpdir === undefined) {
                delete process.env.TMPDIR;
            } else {
                process.env.TMPDIR = previousTmpdir;
            }
        });
        process.env.TMPDIR = fs.realpathSync(os.tmpdir());
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'r-interactive-editor-'));
        resources.add('directories', root, () => fs.rmSync(root, { recursive: true, force: true }));
        previousStorage = vscode.workspace
            .getConfiguration('r')
            .inspect<string>('interactive.storagePath')?.globalValue;
        resources.add('settings', 'interactive.storagePath', () =>
            vscode.workspace
                .getConfiguration('r')
                .update(
                    'interactive.storagePath',
                    previousStorage,
                    vscode.ConfigurationTarget.Global,
                ),
        );
        await vscode.workspace
            .getConfiguration('r')
            .update('interactive.storagePath', root, vscode.ConfigurationTarget.Global);
        // Reproduce the user profile setting that makes lintr read virtual cell paths.
        fs.writeFileSync(
            path.join(root, '.Rprofile'),
            'options(languageserver.lint_cache = TRUE)\n',
        );
        previousRProfile = process.env.R_PROFILE_USER;
        resources.add('environment', 'R_PROFILE_USER', () => {
            if (previousRProfile === undefined) {
                delete process.env.R_PROFILE_USER;
            } else {
                process.env.R_PROFILE_USER = previousRProfile;
            }
        });
        process.env.R_PROFILE_USER = path.join(root, '.Rprofile');
        fs.mkdirSync(path.join(root, 'library'));
        fs.cpSync(path.join(extensionRoot, 'sess'), path.join(root, 'sess'), { recursive: true });
        await promisify(execFile)('R', [
            'CMD',
            'INSTALL',
            '--clean',
            `--library=${path.join(root, 'library')}`,
            path.join(root, 'sess'),
        ]);
        await vscode.extensions.getExtension('REditorSupport.r')?.activate();
        resources.add('detach', 'Interactive views', () =>
            vscode.commands.executeCommand('r.interactive.detach'),
        );
        const service = languageService();
        originalLanguageClients = new Set(service.clients.values());
        const clients = new Map<LanguageClient, string>();
        const waitForUpdates = (phase: 'updates' | 'final-updates') => {
            for (const [key, pending] of service.clientUpdates) {
                resources.add(phase, `client update ${key}`, () => pending);
            }
            [...service.stoppingClients].forEach((pending, index) =>
                resources.add(phase, `stopping client ${index}`, () => pending),
            );
            [...deferredStops].forEach((pending, index) =>
                resources.add(phase, `deferred client stop ${index}`, () => pending),
            );
        };
        const stopClients = (phase: 'clients' | 'final-clients', remove: boolean) => {
            for (const [key, client] of service.clients) {
                if (!originalLanguageClients.has(client)) {
                    clients.set(client, key);
                    if (remove) {
                        service.clients.delete(key);
                    }
                }
            }
            for (const [client, key] of clients) {
                resources.add(phase, `language client ${key}`, () => stopLanguageClient(client));
            }
        };
        resources.add('updates', 'pending language-service work', () => waitForUpdates('updates'));
        // Stop before tab-close handlers can start an unobserved stop.
        resources.add('clients', 'suite language clients', () => stopClients('clients', false));
        resources.add('final-updates', 'tab-close language-service work', () =>
            waitForUpdates('final-updates'),
        );
        resources.add('final-clients', 'remaining language clients', () =>
            stopClients('final-clients', true),
        );
        await until(
            () => [...languageService().clients.values()].some((client) => client.isRunning()),
            'Timed out starting the R language server for Interactive language-service integration tests',
        );
        originalLanguageClients = new Set(languageService().clients.values());
        // Startup restoration may activate R before this suite configures its private
        // registry. Recreate only the manager, just as a host reload would do.
        const context = bundleContext();
        previousConnections = context.workspaceState.get('r.interactive.connections');
        resources.add('connections', 'r.interactive.connections', () =>
            context.workspaceState.update('r.interactive.connections', previousConnections),
        );
        await context.workspaceState.update('r.interactive.connections', []);
        recreateManager(context);
        agents = [];
        manifests = [];
        for (let i = 0; i < 2; i++) {
            const id = randomUUID();
            const config: AgentConfig = {
                id,
                generation: randomUUID(),
                label: `Editor test ${i}`,
                directory: root,
                storage: path.join(root, id),
                library: path.join(root, 'library'),
                rPath: 'R',
                resources: path.join(extensionRoot, 'R'),
                provider: 'arf',
                arfPath: process.env.ARF_PATH ?? 'arf',
                supervision: 'detached',
                plotBackend: 'auto',
                historyLimit: 50,
                maxOutputBytes: 1048576,
                maxJournalBytes: 16777216,
            };
            const agent = new SessionAgent(config);
            agents.push(agent);
            manifests.push(await agent.start());
            fs.writeFileSync(path.join(config.storage, 'config.json'), JSON.stringify(config));
        }
    });
    // Mocha also runs teardown after a failed setup, retaining its original
    // failure separately from the aggregated cleanup failures.
    suiteTeardown(async () => {
        await resources.dispose();
    });
    // Mocha does not await a test that exceeds its timeout, so a wait that
    // outlives the test would run its cleanup while a later test is using the
    // shared notebook and input. Every wait therefore ends early enough for
    // the cleanup to finish before Mocha advances.
    const cleanupReserveMs = 5000;
    let runningTest: { test: Mocha.Runnable; started: number } | undefined;
    // The stage diagnostics of the running test, which teardown reports when
    // the test fails, including by a Mocha timeout.
    let testDiagnostics: FailureDiagnostics | undefined;
    let restoreWorkspaceFocusTracing: (() => void) | undefined;
    let stopWorkspaceFocusSampling: ((failed: boolean) => Promise<void>) | undefined;
    let tabsBeforeTest: TabSnapshot | undefined;
    // Stops of clients that finished starting after a test's cleanup, which
    // later cleanups wait for before the servers' directories are removed.
    const deferredStops = new Set<Promise<void>>();
    let clientsBeforeTest: Set<LanguageClient> | undefined;
    const allTabs = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs);
    // Interactive window tabs have no public input class; like notebook and
    // text tabs, their input has the document's uri, and an Interactive tab
    // also has its input box's.
    const tabInput = (tab: vscode.Tab) => {
        const input = tab.input as { uri?: unknown; inputBoxUri?: unknown } | undefined;
        return {
            uri: input?.uri instanceof vscode.Uri ? input.uri : undefined,
            inputBoxUri: input?.inputBoxUri instanceof vscode.Uri ? input.inputBoxUri : undefined,
        };
    };
    // VS Code creates new Tab objects whenever a group opens or closes, so
    // also recognize the tabs that existed before a test by their inputs.
    // Tabs without a document are told apart by their label.
    type TabSnapshot = Map<vscode.Tab, string>;
    const tabKey = (tab: vscode.Tab): string => {
        const input = tab.input as
            | { uri?: unknown; original?: unknown; modified?: unknown; viewType?: unknown }
            | undefined;
        const uris = [input?.uri, input?.original, input?.modified].filter(
            (uri): uri is vscode.Uri => uri instanceof vscode.Uri,
        );
        return uris.length
            ? uris.map((uri) => uri.toString()).join(' ')
            : `${input?.constructor?.name ?? 'none'} ${typeof input?.viewType === 'string' ? input.viewType : ''} ${tab.label}`;
    };
    const snapshotTabs = (): TabSnapshot => new Map(allTabs().map((tab) => [tab, tabKey(tab)]));
    /**
     * Tabs that are neither an earlier tab nor one recreated for it. When an
     * earlier tab was recreated and another tab with its input was opened,
     * which one is new is unknown, since group positions change when a group
     * opens. Keep both rather than close the earlier tab.
     */
    const tabsOpenedSince = (before: TabSnapshot, tabs = allTabs()): vscode.Tab[] => {
        const current = new Set(tabs);
        const recreatable = new Set(
            [...before].filter(([tab]) => !current.has(tab)).map(([, key]) => key),
        );
        return tabs.filter((tab) => !before.has(tab) && !recreatable.has(tabKey(tab)));
    };
    const settleLanguageService = async (deadline: number): Promise<void> => {
        const service = languageService();
        // An update can start a stop, so look again until nothing is pending.
        while (Date.now() < deadline) {
            const pending = [
                ...service.clientUpdates.values(),
                ...service.stoppingClients,
                ...deferredStops,
            ];
            if (!pending.length) {
                return;
            }
            let timer: NodeJS.Timeout | undefined;
            try {
                await Promise.race([
                    Promise.allSettled(pending),
                    new Promise((resolve) => {
                        timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
                    }),
                ]);
            } finally {
                clearTimeout(timer);
            }
        }
    };
    // Every Interactive notebook, input, and R document can run its own R
    // language server. Close what a test opened, except the shared sessions'
    // notebooks, and stop the servers it started, so they do not use the
    // runner's CPU for the rest of the suite. This never fails the test: each
    // step runs even if an earlier one failed, and failures are only logged.
    const releaseTestResources = async (): Promise<void> => {
        const tabsBefore = tabsBeforeTest;
        const clientsBefore = clientsBeforeTest;
        tabsBeforeTest = undefined;
        clientsBeforeTest = undefined;
        if (!tabsBefore || !clientsBefore) {
            return;
        }
        const attempt = async (step: string, run: () => Promise<void>): Promise<void> => {
            try {
                await run();
            } catch (error) {
                console.error(`[test cleanup] Could not ${step}`, error);
            }
        };
        let tabs: vscode.Tab[];
        let sharedKeys: Set<string>;
        try {
            const shared = new Set(manifests?.map((manifest) => manifest.id));
            const sharedNotebooks = vscode.workspace.notebookDocuments.filter((doc) =>
                shared.has(doc.metadata.rSessionId as string),
            );
            const sharedUris = new Set(sharedNotebooks.map((doc) => doc.uri.toString()));
            sharedKeys = new Set(sharedNotebooks.map((doc) => `vscode-notebook:${doc.uri.fsPath}`));
            tabs = allTabs().filter((tab) => {
                const { uri, inputBoxUri } = tabInput(tab);
                if (uri && sharedUris.has(uri.toString())) {
                    if (inputBoxUri) {
                        sharedKeys.add(inputBoxUri.toString());
                    }
                    return false;
                }
                return true;
            });
            const opened = new Set(tabsOpenedSince(tabsBefore));
            tabs = tabs.filter((tab) => opened.has(tab));
        } catch (error) {
            // Without the shared sessions' resources, nothing can be released safely.
            console.error('[test cleanup] Could not find the resources the test opened', error);
            return;
        }
        const deadline = Date.now() + 10000;
        if (tabs.length) {
            await attempt('close the tabs the test opened', async () => {
                const closingUris = new Set(tabs.map((tab) => tabInput(tab).uri?.toString()));
                // Extension tests skip the save confirmation and discard changes.
                // A stalled renderer can leave closing pending, so stop
                // waiting at the deadline and still stop the clients.
                const closing = Promise.resolve(vscode.window.tabGroups.close(tabs, true));
                closing.catch((error: unknown) =>
                    console.error('[test cleanup] Could not close the tabs the test opened', error),
                );
                let timer: NodeJS.Timeout | undefined;
                const closed = await Promise.race([
                    closing.then(
                        () => true,
                        () => true,
                    ),
                    new Promise<boolean>((resolve) => {
                        timer = setTimeout(
                            () => resolve(false),
                            Math.max(0, deadline - Date.now()),
                        );
                    }),
                ]).finally(() => clearTimeout(timer));
                if (!closed) {
                    console.error('[test cleanup] Closing the tabs the test opened did not finish');
                    return;
                }
                while (
                    Date.now() < deadline &&
                    vscode.workspace.notebookDocuments.some((doc) =>
                        closingUris.has(doc.uri.toString()),
                    )
                ) {
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
            });
        }
        await attempt('wait for the language service', () => settleLanguageService(deadline));
        // A server still starting at the deadline is registered only once it
        // has started. Stop it then, before any later work queued for its key
        // runs, so a later test that needs that key starts its own server.
        await attempt('follow the language clients still starting', () => {
            stopClientsWhenStarted(clientsBefore, sharedKeys);
            return Promise.resolve();
        });
        // Stop servers the test started that closing did not stop, such as one
        // for a document opened without an editor.
        await attempt('stop the language clients the test started', () =>
            stopClientsStartedSince(clientsBefore, sharedKeys),
        );
    };
    const stopClientsWhenStarted = (
        clientsBefore: Set<LanguageClient>,
        sharedKeys: Set<string>,
    ): void => {
        const service = languageService();
        for (const [key, update] of service.clientUpdates) {
            if (sharedKeys.has(key)) {
                continue;
            }
            void update.then(() => {
                const client = service.clients.get(key);
                if (client && !clientsBefore.has(client)) {
                    service.clients.delete(key);
                    const stopping = stopLanguageClient(client)
                        .catch((error: unknown) =>
                            console.error(
                                `[test cleanup] Could not stop language client ${key}`,
                                error,
                            ),
                        )
                        .finally(() => deferredStops.delete(stopping));
                    deferredStops.add(stopping);
                }
            });
        }
    };
    // Each stop may wait for its server, so stop them together.
    const stopClientsStartedSince = async (
        clientsBefore: Set<LanguageClient>,
        sharedKeys: Set<string>,
    ): Promise<void> => {
        const service = languageService();
        const leftover = [...service.clients].filter(
            ([key, client]) => !clientsBefore.has(client) && !sharedKeys.has(key),
        );
        const results = await Promise.allSettled(
            leftover.map(([key, client]) => {
                service.clients.delete(key);
                return stopLanguageClient(client);
            }),
        );
        results.forEach((result, index) => {
            if (result.status === 'rejected') {
                console.error(
                    `[test cleanup] Could not stop language client ${leftover[index][0]}`,
                    result.reason,
                );
            }
        });
    };
    setup(function () {
        runningTest = this.currentTest && { test: this.currentTest, started: Date.now() };
        tabsBeforeTest = snapshotTabs();
        clientsBeforeTest = new Set(languageService().clients.values());
    });
    teardown(async function () {
        const failed = this.currentTest?.state === 'failed';
        // Close first, so the report records when the test ended.
        testDiagnostics?.close();
        if (failed) {
            testDiagnostics?.report();
        }
        testDiagnostics = undefined;
        restoreWorkspaceFocusTracing?.();
        restoreWorkspaceFocusTracing = undefined;
        const stopSampling = stopWorkspaceFocusSampling;
        stopWorkspaceFocusSampling = undefined;
        runningTest = undefined;
        await stopSampling?.(failed);
        await releaseTestResources();
    });
    const until = async (
        predicate: () => boolean | Promise<boolean>,
        timeoutMessage: string | (() => string) = 'Timed out waiting for notebook execution',
        timeoutMs = 20000,
    ): Promise<void> => {
        // Read the test timeout here because tests may raise it in their body.
        const testTimeoutMs = runningTest?.test.timeout();
        const deadline = Math.min(
            Date.now() + timeoutMs,
            runningTest && testTimeoutMs
                ? runningTest.started + testTimeoutMs - cleanupReserveMs
                : Infinity,
        );
        while (!(await predicate())) {
            if (Date.now() > deadline) {
                throw new Error(
                    typeof timeoutMessage === 'function' ? timeoutMessage() : timeoutMessage,
                );
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
    };
    // languageserver starts and lints after a debounce in a separate R process;
    // on macOS runners a first lint occasionally takes longer than 20 seconds.
    // Tests that wait for it raise their timeout to cover every sequential wait.
    const languageServerWaitMs = 45000;
    const timeoutWithLanguageServerWaits = (waits: number): number =>
        60000 + waits * languageServerWaitMs;
    const untilDiagnostics = (
        document: vscode.TextDocument,
        predicate: (diagnostics: readonly vscode.Diagnostic[]) => boolean,
        description: string,
    ): Promise<void> =>
        until(
            () => predicate(vscode.languages.getDiagnostics(document.uri)),
            () =>
                `Timed out waiting for ${description} on ${document.uri.toString()} ` +
                `(version ${document.version}, text ${JSON.stringify(document.getText())}, ` +
                `language client running: ${String(
                    languageService().clients.get(document.uri.toString())?.isRunning(),
                )}); current diagnostics: ${JSON.stringify(
                    vscode.languages
                        .getDiagnostics(document.uri)
                        .map((item) => `${item.range.start.line}: ${item.message}`),
                )}`,
            languageServerWaitMs,
        );
    function bundleContext(): vscode.ExtensionContext {
        return (
            createRequire(__filename)(path.join(extensionRoot, 'dist/extension')) as {
                extensionContext: vscode.ExtensionContext;
            }
        ).extensionContext;
    }
    function workspaceProvider(): WorkspaceDataProvider {
        return (
            createRequire(__filename)(path.join(extensionRoot, 'dist/extension')) as {
                rWorkspace: WorkspaceDataProvider;
            }
        ).rWorkspace;
    }
    function languageService(): {
        clients: Map<string, LanguageClient>;
        clientUpdates: Map<string, Promise<void>>;
        stoppingClients: Set<Promise<void>>;
    } {
        const service = bundleContext().subscriptions.find(
            (item) => (item as { clients?: unknown }).clients instanceof Map,
        ) as ReturnType<typeof languageService> | undefined;
        assert.ok(service, 'Language service must be registered');
        return service;
    }
    function interactiveManager(context = bundleContext()): InteractiveManager {
        // The HTML Viewer manager also exposes open(); identify the Interactive
        // manager by its session tree as well, including after it is recreated.
        const manager = context.subscriptions.find(
            (item) =>
                typeof (item as InteractiveManager).open === 'function' &&
                typeof (item as InteractiveManager).getChildren === 'function',
        ) as InteractiveManager | undefined;
        assert.ok(manager, 'Interactive manager must be registered');
        return manager;
    }
    function registeredSessionFiles(context: vscode.ExtensionContext): WebRSessionFiles {
        const provider = context.subscriptions.find(
            (item) => 'open' in item && 'readDirectory' in item && 'writeFile' in item,
        );
        assert.ok(provider, 'webR filesystem must be registered by activation');
        return provider as WebRSessionFiles;
    }
    function recreateManager(context: vscode.ExtensionContext): void {
        const manager = interactiveManager(context);
        assert.ok(manager);
        const Manager = (
            Object.getPrototypeOf(manager) as { constructor: typeof InteractiveManager }
        ).constructor;
        manager.dispose();
        context.subscriptions.splice(context.subscriptions.indexOf(manager), 1);
        context.subscriptions.push(new Manager(context, registeredSessionFiles(context)));
    }
    function nodeOverride(name: string): { executable: string; log: string } {
        const node = resolveExecutable('node', root);
        assert.ok(node);
        const directory = path.join(root, name);
        fs.mkdirSync(directory);
        const executable = path.join(directory, 'node'),
            log = path.join(directory, 'launches');
        fs.writeFileSync(
            executable,
            `#!/bin/sh\n[ -z "$ELECTRON_RUN_AS_NODE" ] || exit 1\nprintf '%s\\n' "$1" >>${shellQuote(log)}\nexec ${shellQuote(node)} "$@"\n`,
            { mode: 0o700 },
        );
        return { executable, log };
    }
    function assertNodeLaunched(log: string): void {
        const invocations = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
        // Version probes use -p. Detached launches use -e; tmux/systemd launch
        // the agent file directly. Both must invoke the configured executable.
        assert.ok(
            invocations.some((argument) => argument !== '-p'),
            'The configured Node must launch the session',
        );
    }
    test('test cleanup keeps tabs that existed before the test when a group opens', async () => {
        const source = await vscode.workspace.openTextDocument({
            language: 'r',
            content: 'existing <- 1',
        });
        await vscode.window.showTextDocument(source, { viewColumn: vscode.ViewColumn.One });
        const before = snapshotTabs();
        const inGroup = (uri: vscode.Uri, column: vscode.ViewColumn) => {
            const found = allTabs().find(
                (tab) =>
                    tab.group.viewColumn === column &&
                    tabInput(tab).uri?.toString() === uri.toString(),
            );
            assert.ok(found, `A tab for ${uri.toString()} is open in column ${column}`);
            return found;
        };
        const sourceBefore = inGroup(source.uri, vscode.ViewColumn.One);
        const beside = await vscode.workspace.openTextDocument({
            language: 'r',
            content: 'beside <- 1',
        });
        // Opening a group makes some VS Code versions, such as 1.101,
        // recreate every Tab object; later versions keep them.
        await vscode.commands.executeCommand('workbench.action.newGroupRight');
        const group = vscode.window.tabGroups.activeTabGroup.viewColumn;
        await vscode.window.showTextDocument(beside, { viewColumn: group });
        await vscode.window.showTextDocument(source, { viewColumn: group });
        const sourceAfter = inGroup(source.uri, vscode.ViewColumn.One);
        const recreated = sourceAfter !== sourceBefore;
        const opened = tabsOpenedSince(before);
        assert.ok(!opened.includes(sourceAfter), 'The earlier source tab is kept');
        assert.ok(opened.includes(inGroup(beside.uri, group)), 'The new tab is closed');
        // A recreated earlier tab cannot be told from the same document opened
        // again in the new group, so then both are kept.
        assert.strictEqual(opened.includes(inGroup(source.uri, group)), !recreated);
    });

    test('test cleanup tells recreated earlier tabs from new ones', () => {
        const tab = (path: string) =>
            ({ input: { uri: vscode.Uri.file(path) }, label: path }) as unknown as vscode.Tab;
        const earlier = tab('/earlier.R');
        const before: TabSnapshot = new Map([[earlier, vscode.Uri.file('/earlier.R').toString()]]);
        const recreated = tab('/earlier.R');
        const duplicate = tab('/earlier.R');
        const added = tab('/added.R');
        // The earlier tab object remains: an extra tab with its input is new.
        assert.deepStrictEqual(tabsOpenedSince(before, [earlier, duplicate, added]), [
            duplicate,
            added,
        ]);
        // The earlier tab was recreated, as VS Code 1.101 does when a group opens.
        assert.deepStrictEqual(tabsOpenedSince(before, [recreated, added]), [added]);
        // Which of two tabs with the recreated tab's input is new is unknown.
        assert.deepStrictEqual(tabsOpenedSince(before, [recreated, duplicate, added]), [added]);
    });

    test('test cleanup stops a language client that finishes starting after its deadline', async () => {
        const service = languageService();
        const key = 'test-cleanup-overdue-startup';
        let finish!: () => void;
        const update = new Promise<void>((resolve) => {
            finish = resolve;
        });
        const stop = sinon.stub().resolves();
        const client = { stop, state: State.Running } as unknown as LanguageClient;
        service.clientUpdates.set(key, update);
        try {
            stopClientsWhenStarted(new Set(service.clients.values()), new Set());
            // The startup registers its client after cleanup has looked.
            service.clients.set(key, client);
            service.clientUpdates.delete(key);
            finish();
            await until(() => stop.called, 'The late client was not stopped', 5000);
            assert.ok(!service.clients.has(key));
        } finally {
            service.clientUpdates.delete(key);
            if (service.clients.get(key) === client) {
                service.clients.delete(key);
            }
        }
    });

    test('test cleanup waits for a late client stop that is still pending', async () => {
        const service = languageService();
        const key = 'test-cleanup-pending-late-stop';
        let finish!: () => void;
        const update = new Promise<void>((resolve) => {
            finish = resolve;
        });
        let stopped!: () => void;
        const stop = sinon.stub().returns(
            new Promise<void>((resolve) => {
                stopped = resolve;
            }),
        );
        const client = { stop, state: State.Running } as unknown as LanguageClient;
        service.clientUpdates.set(key, update);
        try {
            stopClientsWhenStarted(new Set(service.clients.values()), new Set());
            service.clients.set(key, client);
            service.clientUpdates.delete(key);
            finish();
            await until(() => stop.called, 'The late client was not stopped', 5000);
            let settled = false;
            const settling = settleLanguageService(Date.now() + 5000).then(() => {
                settled = true;
            });
            await new Promise((resolve) => setTimeout(resolve, 100));
            assert.ok(!settled, 'Cleanup waits for the pending stop');
            stopped();
            await settling;
        } finally {
            stopped();
            service.clientUpdates.delete(key);
            if (service.clients.get(key) === client) {
                service.clients.delete(key);
            }
        }
    });

    test('missing native R and arf still offers webR and the native setup action', async () => {
        const config = vscode.workspace.getConfiguration('r');
        const previous = config.inspect<string>('interactive.arfPath')?.globalValue;
        const missing = path.join(root, 'missing-arf');
        const previousR = config.inspect<string>('executablePath')?.globalValue;
        await config.update(
            'executablePath',
            path.join(root, 'missing-R'),
            vscode.ConfigurationTarget.Global,
        );
        await config.update('interactive.arfPath', missing, vscode.ConfigurationTarget.Global);
        const entries = fs.readdirSync(root);
        const picker = sinon.stub(vscode.window, 'showQuickPick').resolves(undefined);
        const input = sinon.stub(vscode.window, 'showInputBox').resolves(undefined);
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        const commands = sinon.stub(vscode.commands, 'executeCommand').callThrough();
        commands.withArgs('workbench.action.openSettings', 'r.interactive.arfPath').resolves();
        try {
            await vscode.commands.executeCommand('r.interactive.new');
            const choices = picker.firstCall.args[0] as (vscode.QuickPickItem & {
                value: string;
            })[];
            assert.deepStrictEqual(
                choices.map((item) => item.value),
                ['webr', 'configure'],
            );
            assert.ok(choices[1].detail?.includes(missing));
            picker.resolves(choices[1]);
            await vscode.commands.executeCommand('r.interactive.new');
            sinon.assert.calledOnce(
                commands.withArgs('workbench.action.openSettings', 'r.interactive.arfPath'),
            );
            sinon.assert.notCalled(input);
            picker.resolves(choices[0]);
            await vscode.commands.executeCommand('r.interactive.new');
            sinon.assert.calledOnce(input);
            sinon.assert.notCalled(errors);
            assert.deepStrictEqual(fs.readdirSync(root), entries);
        } finally {
            await config.update('executablePath', previousR, vscode.ConfigurationTarget.Global);
            commands.restore();
            picker.restore();
            input.restore();
            errors.restore();
            await config.update('interactive.arfPath', previous, vscode.ConfigurationTarget.Global);
        }
    });
    test('without a folder resource, the first folder’s arf setting applies, as its directory does', async () => {
        const folders = ['first', 'second'].map((name, index) => {
            fs.mkdirSync(path.join(root, name), { recursive: true });
            return { uri: vscode.Uri.file(path.join(root, name)), name, index };
        });
        const missing = path.join(root, 'first-folder-arf');
        const getConfiguration = vscode.workspace.getConfiguration.bind(vscode.workspace);
        const stubs = [
            sinon.stub(vscode.workspace, 'workspaceFolders').value(folders),
            sinon.stub(vscode.workspace, 'getWorkspaceFolder').returns(undefined),
            // Only the first folder sets arf; other scopes keep their settings.
            sinon
                .stub(vscode.workspace, 'getConfiguration')
                .callsFake((section?: string, scope?: vscode.ConfigurationScope | null) => {
                    const config = getConfiguration(section, scope);
                    if (
                        section !== 'r' ||
                        !(scope instanceof vscode.Uri) ||
                        scope.toString() !== folders[0].uri.toString()
                    ) {
                        return config;
                    }
                    // The configuration object is frozen, so a copy replaces `get`.
                    return {
                        ...config,
                        get: (key: string, fallback?: unknown) =>
                            key === 'interactive.arfPath' ? missing : config.get(key, fallback),
                    } as vscode.WorkspaceConfiguration;
                }),
        ];
        const picker = sinon.stub(vscode.window, 'showQuickPick').resolves(undefined);
        try {
            // No editor is active, as when Connect runs from an empty window.
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            await vscode.commands.executeCommand('r.interactive.new');
            const choices = picker.firstCall.args[0] as (vscode.QuickPickItem & {
                value: string;
            })[];
            assert.deepStrictEqual(
                choices.map((item) => item.value),
                ['webr', 'configure'],
            );
            assert.ok(choices[1].detail?.includes(missing), choices[1].detail);
        } finally {
            picker.restore();
            stubs.forEach((stub) => stub.restore());
        }
    });
    test('a session created from Connect uses the folder that the picker listed for', async () => {
        const folders = ['first', 'second'].map((name, index) => {
            fs.mkdirSync(path.join(root, name), { recursive: true });
            return { uri: vscode.Uri.file(path.join(root, name)), name, index };
        });
        // Each folder sets an arf that does not exist, so creation offers to configure it.
        const missing = folders.map((folder) => path.join(root, `${folder.name}-folder-arf`));
        const getConfiguration = vscode.workspace.getConfiguration.bind(vscode.workspace);
        let active: vscode.TextEditor | undefined;
        const sandbox = sinon.createSandbox();
        try {
            sandbox.stub(vscode.workspace, 'workspaceFolders').value(folders);
            sandbox
                .stub(vscode.workspace, 'getWorkspaceFolder')
                .callsFake((uri: vscode.Uri) =>
                    folders.find(
                        (folder) =>
                            uri.fsPath === folder.uri.fsPath ||
                            uri.fsPath.startsWith(folder.uri.fsPath + path.sep),
                    ),
                );
            sandbox
                .stub(vscode.workspace, 'getConfiguration')
                .callsFake((section?: string, scope?: vscode.ConfigurationScope | null) => {
                    const config = getConfiguration(section, scope);
                    const index =
                        section === 'r' && scope instanceof vscode.Uri
                            ? folders.findIndex(
                                  (folder) => folder.uri.toString() === scope.toString(),
                              )
                            : -1;
                    if (index < 0) {
                        return config;
                    }
                    // The configuration object is frozen, so a copy replaces `get`.
                    return {
                        ...config,
                        get: (key: string, fallback?: unknown) =>
                            key === 'interactive.arfPath'
                                ? missing[index]
                                : config.get(key, fallback),
                    } as vscode.WorkspaceConfiguration;
                });
            // No editor is active when the picker opens.
            sandbox.stub(vscode.window, 'activeTextEditor').get(() => active);
            const picker = sandbox.stub(vscode.window, 'showQuickPick');
            let listing: string | undefined;
            picker.onFirstCall().callsFake((async (items: unknown) => {
                const choices = (await items) as (vscode.QuickPickItem & {
                    create?: boolean;
                    configureArf?: boolean;
                })[];
                // Listing reports the arf it checked, as creation offers it.
                listing = choices.find((choice) => choice.configureArf)?.detail;
                // While the picker is open, a file in the second folder becomes active.
                active = {
                    document: { uri: vscode.Uri.file(path.join(folders[1].uri.fsPath, 'a.R')) },
                } as vscode.TextEditor;
                return choices.find((choice) => choice.create);
            }) as never);
            picker.onSecondCall().resolves(undefined);
            await vscode.commands.executeCommand('r.interactive.connect');
            sinon.assert.calledTwice(picker);
            assert.ok(listing?.includes(missing[0]), listing);
            const providers = picker.secondCall.args[0] as (vscode.QuickPickItem & {
                value: string;
            })[];
            assert.deepStrictEqual(
                providers.map((item) => item.value),
                ['webr', 'configure'],
            );
            assert.ok(providers[1].detail?.includes(missing[0]), providers[1].detail);
        } finally {
            sandbox.restore();
            folders.forEach((folder) =>
                fs.rmSync(folder.uri.fsPath, { recursive: true, force: true }),
            );
        }
    });
    test('usable custom arf is offered, but removal while naming a session prevents launch', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const config = vscode.workspace.getConfiguration('r');
        const previous = config.inspect<string>('interactive.arfPath')?.globalValue;
        const executable = path.join(root, 'custom arf');
        fs.writeFileSync(executable, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
        await config.update(
            'interactive.arfPath',
            `"${executable}"`,
            vscode.ConfigurationTarget.Global,
        );
        const picker = sinon.stub(vscode.window, 'showQuickPick').resolves(undefined);
        const input = sinon.stub(vscode.window, 'showInputBox').callsFake(() => {
            fs.unlinkSync(executable);
            return Promise.resolve('Removed arf');
        });
        const warning = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            await vscode.commands.executeCommand('r.interactive.new');
            const choices = picker.firstCall.args[0] as (vscode.QuickPickItem & {
                value: string;
            })[];
            assert.deepStrictEqual(
                choices.map((item) => item.value),
                ['arf', 'webr'],
            );
            assert.deepStrictEqual(
                choices.map((item) => item.label),
                ['arf', 'webR'],
            );
            assert.ok(choices.every((item) => item.description === undefined));
            assert.strictEqual(choices[0].detail, executable);
            picker.resolves(choices[0]);
            await vscode.commands.executeCommand('r.interactive.new');
            sinon.assert.calledOnce(warning);
            sinon.assert.notCalled(errors);
            assert.match(warning.firstCall.args[0], /Cannot start Headless arf/);
            assert.ok(
                !fs.existsSync(path.join(root, 'runtimes')),
                'No runtime or agent should be created',
            );
        } finally {
            picker.restore();
            input.restore();
            warning.restore();
            errors.restore();
            fs.rmSync(executable, { force: true });
            await config.update('interactive.arfPath', previous, vscode.ConfigurationTarget.Global);
        }
    });
    test('a removed VS Code runtime is reported before installing a runtime or creating a session', async () => {
        const executable = sinon
            .stub(process, 'execPath')
            .value(path.join(root, 'removed-host-runtime'));
        const entries = fs.readdirSync(root);
        const picker = sinon
            .stub(vscode.window, 'showQuickPick')
            .resolves({ label: 'arf', value: 'arf' } as vscode.QuickPickItem);
        const input = sinon.stub(vscode.window, 'showInputBox').resolves('Missing Node');
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            await vscode.commands.executeCommand('r.interactive.new');
            sinon.assert.calledOnce(errors);
            assert.match(errors.firstCall.args[0], /Reload VS Code.*VS Code Server/);
            assert.deepStrictEqual(fs.readdirSync(root), entries);
        } finally {
            picker.restore();
            input.restore();
            errors.restore();
            executable.restore();
        }
    });
    test('an invalid Node override is reported before installing a runtime or creating a session', async () => {
        const settings = vscode.workspace.getConfiguration('r');
        const previous = settings.inspect<string>('interactive.nodePath')?.globalValue;
        const entries = fs.readdirSync(root);
        const picker = sinon
            .stub(vscode.window, 'showQuickPick')
            .resolves({ label: 'arf', value: 'arf' } as vscode.QuickPickItem);
        const input = sinon.stub(vscode.window, 'showInputBox').resolves('Missing Node override');
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            await settings.update(
                'interactive.nodePath',
                path.join(root, 'missing-node'),
                vscode.ConfigurationTarget.Global,
            );
            await vscode.commands.executeCommand('r.interactive.new');
            sinon.assert.calledOnce(errors);
            assert.match(errors.firstCall.args[0], /r\.interactive\.nodePath.*remote server/);
            assert.deepStrictEqual(fs.readdirSync(root), entries);
        } finally {
            picker.restore();
            input.restore();
            errors.restore();
            await settings.update(
                'interactive.nodePath',
                previous,
                vscode.ConfigurationTarget.Global,
            );
        }
    });
    test('the webR picker runs a selection and renders a PNG without native R or arf', async () => {
        const config = vscode.workspace.getConfiguration('r');
        const overrides = {
            executablePath: path.join(root, 'missing-native-R'),
            'interactive.arfPath': path.join(root, 'missing-native-arf'),
            'interactive.supervision': 'detached',
        };
        const previous = Object.keys(overrides).map(
            (key) => [key, config.inspect<string>(key)?.globalValue] as const,
        );
        // Seed the same versioned cache the detached agent uses, using the installed npm assets.
        await prepareNodeWebR(root, (directory) =>
            fs.promises.cp(path.dirname(require.resolve('webr')), directory, { recursive: true }),
        );

        const label = 'webR picker test';
        const sandbox = sinon.createSandbox();
        const folder = { uri: vscode.Uri.file(root), name: label, index: 0 };
        sandbox.stub(vscode.workspace, 'workspaceFolders').value([folder]);
        const errors = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        sandbox.stub(vscode.window, 'showQuickPick').callsFake((async (items: unknown) => {
            const choices = (await items) as (vscode.QuickPickItem & { value?: string })[];
            const selected = choices.find((item) => item.value === 'webr');
            assert.ok(selected, 'The picker should offer webR');
            return selected;
        }) as never);
        sandbox.stub(vscode.window, 'showInputBox').resolves(label);
        let manifest: SessionManifest | undefined;
        const viewerPanels: vscode.WebviewPanel[] = [];
        const pages = new Map<vscode.WebviewPanel, Record<string, unknown>>();
        try {
            for (const [key, value] of Object.entries(overrides)) {
                await config.update(key, value, vscode.ConfigurationTarget.Global);
            }
            await vscode.commands.executeCommand('r.interactive.new');
            const manager = interactiveManager();
            manager.refresh();
            manifest = manager.getChildren().find((item) => item.label === label);
            assert.ok(manifest, JSON.stringify(errors.args));
            assert.strictEqual(manifest.provider, 'webr');
            assert.strictEqual(manifest.supervision, 'detached');
            const saved = JSON.parse(
                fs.readFileSync(path.join(root, manifest.id, 'config.json'), 'utf8'),
            ) as AgentConfig;
            assert.strictEqual(saved.jdvStartup, undefined);
            const { views } = manager as unknown as { views: Map<string, { client: AgentClient }> };
            const view = views.get(`${manifest.id}:${manifest.generation}`);
            assert.ok(view);
            const requests = sandbox.spy(view.client, 'request');
            assert.ok(await view.client.claim());
            const claim = requests.withArgs('claim').firstCall;
            assert.strictEqual(claim.args[1]?.jdvAddress, undefined);
            const notebook = vscode.workspace.notebookDocuments.find(
                (doc) => doc.metadata.rSessionId === manifest?.id,
            );
            assert.ok(notebook, JSON.stringify(errors.args));

            const code = 'value <- 6 * 7\ncat("webR result", value, "\\n")\nplot(1:3)';
            const document = await vscode.workspace.openTextDocument({
                content: code,
                language: 'r',
            });
            // Run Selection reads the focused editor. Earlier tests can leave a
            // split layout where column one is visible but the Interactive input owns focus.
            const editor = await vscode.window.showTextDocument(document, {
                viewColumn: vscode.ViewColumn.Active,
                preserveFocus: false,
                preview: false,
            });
            editor.selection = new vscode.Selection(
                document.positionAt(0),
                document.positionAt(code.length),
            );
            await until(
                () =>
                    vscode.window.activeTextEditor === editor &&
                    document.getText(editor.selection) === code,
                'Run Selection needs the source editor and its full selection',
            );
            await vscode.commands.executeCommand('r.runSelection');
            await until(() =>
                notebook
                    .getCells()
                    .some(
                        (cell) =>
                            cell.document.getText().includes('plot(1:3)') &&
                            cell.executionSummary?.success === true,
                    ),
            );
            const cell = notebook
                .getCells()
                .find((item) => item.document.getText().includes('plot(1:3)'));
            assert.ok(cell);
            const items = cell.outputs.flatMap((output) => output.items);
            assert.ok(
                items.some(
                    (item) =>
                        item.mime.includes('stdout') &&
                        Buffer.from(item.data).toString().includes('webR result 42'),
                ),
            );
            const png = items.find((item) => item.mime === 'image/png');
            const rich = items.find((item) => item.mime === DISPLAY_MIME);
            assert.ok(png && rich);
            const plot = JSON.parse(Buffer.from(rich.data).toString()) as {
                kind: string;
                imageData: string;
            };
            assert.strictEqual(plot.kind, 'plot');
            assert.strictEqual(plot.imageData, Buffer.from(png.data).toString('base64'));
            assert.strictEqual(
                Buffer.from(png.data).subarray(0, 8).toString('hex'),
                '89504e470d0a1a0a',
            );

            // Exercise both View() and the controls of the notebook renderer.
            const examples = 'mtcars; lst <- list(nested = list(answer = 42)); lst';
            await vscode.commands.executeCommand('r.runSelection', examples);
            const viewerCell = () =>
                notebook.getCells().find((item) => item.document.getText() === examples);
            await until(() => viewerCell()?.executionSummary?.success === true);
            const displays = viewerCell()!
                .outputs.flatMap((output) => output.items)
                .filter((item) => item.mime === DISPLAY_MIME)
                .map(
                    (item) =>
                        JSON.parse(Buffer.from(item.data).toString()) as Record<string, unknown>,
                );
            assert.deepStrictEqual(
                displays.map((item) => item.kind),
                ['table', 'list'],
            );
            assert.strictEqual(
                (displays[0].rows as Record<string, unknown>[])[0]['0'],
                'Mazda RX4',
            );
            assert.strictEqual((displays[1].children as { label: string }[])[0].label, 'nested');
            await vscode.commands.executeCommand(
                'interactive.open',
                { preserveFocus: false },
                notebook.uri,
            );
            const owner = vscode.window.visibleNotebookEditors.find(
                (item) => item.notebook === notebook,
            );
            assert.ok(owner);
            const actions = manager as unknown as {
                rendererMessage(
                    editor: vscode.NotebookEditor,
                    message: Record<string, unknown>,
                ): Promise<void>;
            };
            const createPanel = vscode.window.createWebviewPanel;
            sandbox
                .stub(vscode.window, 'createWebviewPanel')
                .callsFake((type, title, column, options) => {
                    const panel = createPanel(type, title, column, options);
                    if (type === 'dataview') {
                        viewerPanels.push(panel);
                        const post = panel.webview.postMessage.bind(panel.webview);
                        sandbox
                            .stub(panel.webview, 'postMessage')
                            .callsFake((message: Record<string, unknown>) => {
                                const result = message.result as { rows?: unknown[] } | undefined;
                                if (
                                    result?.rows?.length ||
                                    Array.isArray(message.children) ||
                                    message.error
                                ) {
                                    pages.set(panel, message);
                                }
                                return post(message);
                            });
                    }
                    return panel;
                });
            for (const display of displays) {
                await actions.rendererMessage(owner, {
                    action: display.kind,
                    generation: display.generation,
                    displayId: display.displayId,
                });
                const opened = viewerPanels.at(-1)!;
                await until(() => pages.has(opened));
                const response = pages.get(opened)!;
                assert.ok(!response.error, String(response.error));
                if (display.kind === 'table') {
                    assert.strictEqual((response.result as { rows: unknown[] }).rows.length, 32);
                    assert.match(opened.webview.html, /getViewerGridOptions\(0\)/);
                } else {
                    assert.strictEqual(
                        (response.children as { label: string }[])[0].label,
                        'nested',
                    );
                }
            }
            assert.strictEqual(viewerPanels.length, 2, JSON.stringify(errors.args));
            assert.match(viewerPanels[0].title, /table/i);
            assert.match(viewerPanels[1].title, /list/i);
            for (const [code, title] of [
                ['View(mtcars, "Worker table")', 'Worker table'],
                ['View(1:3, "Worker vector")', 'Worker vector'],
            ]) {
                await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
                await vscode.commands.executeCommand(
                    'interactive.open',
                    { preserveFocus: false },
                    notebook.uri,
                );
                await vscode.commands.executeCommand('r.runSelection', code);
                await until(() =>
                    viewerPanels.some((panel) => panel.title === title && pages.has(panel)),
                );
            }
        } finally {
            try {
                for (const panel of viewerPanels) {
                    panel.dispose();
                }
                if (manifest) {
                    sandbox
                        .stub(vscode.window, 'showWarningMessage')
                        .resolves('Stop Session' as never);
                    await vscode.commands.executeCommand('r.interactive.stop', manifest);
                    await vscode.commands.executeCommand('r.interactive.detach', manifest);
                }
            } finally {
                sandbox.restore();
                for (const [key, value] of previous) {
                    await config.update(key, value, vscode.ConfigurationTarget.Global);
                }
            }
        }
    });
    test('opens and saves files in their owning webR session and rejects writes after restart', async function () {
        this.timeout(90000);
        const config = vscode.workspace.getConfiguration('r');
        const previous = config.inspect('interactive.supervision')?.globalValue;
        const sandbox = sinon.createSandbox();
        const manager = interactiveManager();
        const ui = manager as unknown as {
            status: vscode.StatusBarItem;
            views: Map<string, { controller: vscode.NotebookController; client: AgentClient }>;
        };
        const opened: SessionManifest[] = [];
        const names = ['file owner A', 'file owner B'];
        const file = '/tmp/owner-script.R';
        const navigated: string[] = [];
        const errors = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        sandbox
            .stub(vscode.workspace, 'workspaceFolders')
            .value([{ uri: vscode.Uri.file(root), name: 'mounted project', index: 0 }]);
        sandbox.stub(vscode.window, 'showQuickPick').callsFake((async (
            items: unknown,
            options: vscode.QuickPickOptions,
        ) => {
            const choices = (await items) as (vscode.QuickPickItem & {
                value?: string;
                path?: string;
            })[];
            const provider = choices.find((item) => item.value === 'webr');
            if (provider) {
                return provider;
            }
            assert.match(options.title ?? '', /webR/);
            const target = options.title?.endsWith(' · /') ? '/tmp' : file;
            navigated.push(target);
            const choice = choices.find((item) => item.path === target);
            assert.ok(choice, 'The file picker should offer ' + target);
            return choice;
        }) as never);
        sandbox.stub(vscode.window, 'showInputBox').callsFake(() => Promise.resolve(names.shift()));
        sandbox
            .stub(vscode.window, 'showWarningMessage')
            .callsFake(((_message: string, ...items: unknown[]) =>
                Promise.resolve(
                    items.includes('Restart Session') ? 'Restart Session' : 'Stop Session',
                )) as never);

        async function start(label: string) {
            await vscode.commands.executeCommand('r.interactive.new');
            manager.refresh();
            const manifest = manager.getChildren().find((m) => m.label === label);
            assert.ok(manifest, JSON.stringify(errors.args));
            opened.push(manifest);
            const notebook = vscode.workspace.notebookDocuments.find(
                (n) => n.metadata.rSessionId === manifest.id,
            );
            assert.ok(notebook);
            return { manifest, notebook };
        }
        async function finished(
            notebook: vscode.NotebookDocument,
            source: string,
        ): Promise<vscode.NotebookCell> {
            const find = () =>
                notebook.getCells().find((cell) => cell.document.getText() === source);
            await until(
                () => find()?.executionSummary?.success === true,
                () =>
                    'webR source did not complete: ' +
                    JSON.stringify({
                        source,
                        errors: errors.args,
                        cells: notebook
                            .getCells()
                            .map((c) => [c.document.getText(), c.executionSummary?.success]),
                    }),
            );
            return find()!;
        }
        async function focus(document: vscode.TextDocument): Promise<void> {
            const editor = await vscode.window.showTextDocument(document, {
                viewColumn: vscode.ViewColumn.Active,
                preserveFocus: false,
                preview: false,
            });
            await until(() => vscode.window.activeTextEditor === editor);
        }
        async function replace(document: vscode.TextDocument, text: string): Promise<void> {
            const edit = new vscode.WorkspaceEdit();
            edit.replace(
                document.uri,
                new vscode.Range(
                    document.positionAt(0),
                    document.positionAt(document.getText().length),
                ),
                text,
            );
            assert.ok(await vscode.workspace.applyEdit(edit));
        }
        const sessionDocument = (manifest: SessionManifest) =>
            vscode.workspace.textDocuments.find(
                (doc) =>
                    doc.uri.scheme === 'vscode-r-webr' &&
                    doc.uri.authority === manifest.id &&
                    doc.uri.path === '/' + manifest.generation + file,
            );
        try {
            await config.update(
                'interactive.supervision',
                'detached',
                vscode.ConfigurationTarget.Global,
            );
            await prepareNodeWebR(root, (dir) =>
                fs.promises.cp(path.dirname(require.resolve('webr')), dir, { recursive: true }),
            );
            const a = await start('file owner A');
            const view = [...ui.views.values()].find(
                (item) => item.client.manifest.id === a.manifest.id,
            );
            assert.ok(view);
            await until(
                () =>
                    view.controller.label.startsWith('webR: file owner A') &&
                    ui.status.text.includes('webR: file owner A'),
            );
            assert.match(String(manager.getTreeItem(a.manifest).description), /webR/);
            await until(() =>
                a.notebook.getCells().some((cell) => {
                    const text = cell.document.getText();
                    return (
                        cell.kind === vscode.NotebookCellKind.Markup &&
                        text.includes('/project') &&
                        text.includes('/tmp') &&
                        text.includes('Open webR Session File')
                    );
                }),
            );
            const makeA =
                'owner <- "A"; writeLines("initial_A <- TRUE", "/tmp/owner-script.R"); file.edit("/tmp/owner-script.R")';
            await vscode.commands.executeCommand('r.runSelection', makeA);
            await finished(a.notebook, makeA);
            await until(
                () => !!sessionDocument(a.manifest),
                () => 'file.edit() did not open the owner file: ' + JSON.stringify(errors.args),
            );
            const docA = sessionDocument(a.manifest)!;
            assert.match(docA.getText(), /initial_A/);
            assert.strictEqual(docA.languageId, 'r');

            const b = await start('file owner B');
            const makeB = 'owner <- "B"; writeLines("initial_B <- TRUE", "/tmp/owner-script.R")';
            await vscode.commands.executeCommand('r.runSelection', makeB);
            await finished(b.notebook, makeB);
            await vscode.commands.executeCommand('r.interactive.openSessionFile', b.manifest);
            await until(() => !!sessionDocument(b.manifest));
            const docB = sessionDocument(b.manifest)!;
            assert.match(docB.getText(), /initial_B/);
            assert.notStrictEqual(docA.uri.toString(), docB.uri.toString());
            assert.deepStrictEqual(navigated, ['/tmp', file]);

            await focus(docA);
            const saved =
                'stopifnot(owner == "A", any(grepl("saved_A", readLines("/tmp/owner-script.R")))); saved_A <- 21';
            await replace(docA, saved);
            assert.ok(await docA.save());
            await vscode.commands.executeCommand('r.runSource');
            await finished(a.notebook, saved);
            const unsaved =
                'stopifnot(owner == "A", saved_A == 21, !any(grepl("unsaved_A", readLines("/tmp/owner-script.R")))); unsaved_A <- saved_A * 2';
            await replace(docA, unsaved);
            assert.ok(docA.isDirty);
            await vscode.commands.executeCommand('r.runSource');
            await finished(a.notebook, unsaved);
            assert.ok(
                docA.isDirty,
                'Run Source should execute an unsaved editor buffer without implicitly saving it',
            );
            assert.ok(
                !b.notebook
                    .getCells()
                    .some((cell) => [saved, unsaved].includes(cell.document.getText())),
            );
            assert.match(
                Buffer.from(await vscode.workspace.fs.readFile(docB.uri)).toString(),
                /initial_B/,
            );
            // Save current content so closing the test tabs never needs a discard prompt.
            assert.ok(await docA.save());

            fs.writeFileSync(path.join(root, 'host-source.R'), 'host_file <- TRUE');
            await vscode.commands.executeCommand(
                'r.interactive.openSessionFile',
                b.manifest,
                '/project/host-source.R',
            );
            await until(
                () =>
                    vscode.window.activeTextEditor?.document.uri.toString() ===
                    vscode.Uri.file(path.join(root, 'host-source.R')).toString(),
            );
            await vscode.commands.executeCommand('r.interactive.restart', a.manifest);
            manager.refresh();
            const restarted = manager
                .getChildren()
                .find((m) => m.id === a.manifest.id && m.generation !== a.manifest.generation);
            assert.ok(restarted, JSON.stringify(errors.args));
            opened[0] = restarted;
            const replacement = [...ui.views.values()].find(
                (item) =>
                    item.client.manifest.id === restarted.id &&
                    item.client.manifest.generation === restarted.generation,
            );
            assert.ok(replacement);
            const freshCode = 'writeLines("new_generation", "/tmp/owner-script.R")';
            await replacement.client.request('submit', {
                submission: { id: randomUUID(), code: freshCode },
            });
            await finished(a.notebook, freshCode);
            await assert.rejects(
                Promise.resolve(vscode.workspace.fs.writeFile(docA.uri, Buffer.from('stale save'))),
            );
            assert.match(
                Buffer.from(await vscode.workspace.fs.readFile(docB.uri)).toString(),
                /initial_B/,
            );
            const freshUri = docA.uri.with({ path: '/' + restarted.generation + file });
            assert.match(
                Buffer.from(await vscode.workspace.fs.readFile(freshUri)).toString(),
                /new_generation/,
            );
            assert.ok(errors.notCalled, JSON.stringify(errors.args));
        } finally {
            try {
                for (const manifest of opened.reverse()) {
                    await vscode.commands.executeCommand('r.interactive.stop', manifest);
                    await vscode.commands.executeCommand('r.interactive.detach', manifest);
                }
            } finally {
                sandbox.restore();
                await config.update(
                    'interactive.supervision',
                    previous,
                    vscode.ConfigurationTarget.Global,
                );
            }
        }
    });
    test('missing explicit tmux reports a recovery setting before installing or creating a session', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const config = vscode.workspace.getConfiguration('r');
        const previous = config.inspect<string>('interactive.supervision')?.globalValue;
        const entries = fs.readdirSync(root);
        const picker = sinon
            .stub(vscode.window, 'showQuickPick')
            .resolves({ label: 'arf', value: 'arf' } as vscode.QuickPickItem);
        const previousPath = process.env.PATH;
        // Resolve R normally, then simulate tmux disappearing before launch.
        const input = sinon.stub(vscode.window, 'showInputBox').callsFake(() => {
            process.env.PATH = root;
            return Promise.resolve('Missing tmux');
        });
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            await config.update(
                'interactive.supervision',
                'tmux',
                vscode.ConfigurationTarget.Global,
            );
            await vscode.commands.executeCommand('r.interactive.new');
            sinon.assert.calledOnce(errors);
            assert.match(
                errors.firstCall.args[0],
                /tmux.*remote server.*r\.interactive\.supervision/,
            );
            assert.deepStrictEqual(fs.readdirSync(root), entries);
        } finally {
            process.env.PATH = previousPath;
            picker.restore();
            input.restore();
            errors.restore();
            await config.update(
                'interactive.supervision',
                previous,
                vscode.ConfigurationTarget.Global,
            );
        }
    });
    test('cancels Open Interactive Session from the command palette without opening a notebook or reporting an error', async () => {
        const picker = sinon.stub(vscode.window, 'showQuickPick').resolves(undefined);
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        const created = sinon.spy(vscode.notebooks, 'createNotebookController');
        try {
            await vscode.commands.executeCommand('r.interactive.open');
            sinon.assert.notCalled(errors);
            sinon.assert.calledOnce(picker);
            sinon.assert.notCalled(created);
        } finally {
            picker.restore();
            errors.restore();
            created.restore();
        }
    });
    test('the status-bar picker excludes dead agents without deleting their retained history', async () => {
        const stale = {
            ...manifests[0],
            id: randomUUID(),
            label: 'Stale session',
            endpoint: path.join(root, 'missing', 'control.sock'),
        };
        const storage = path.join(root, stale.id);
        fs.mkdirSync(storage);
        const manifest = path.join(storage, 'manifest.json');
        fs.writeFileSync(manifest, JSON.stringify(stale));
        fs.writeFileSync(path.join(storage, 'retained-history'), 'keep this history');
        const picker = sinon.stub(vscode.window, 'showQuickPick').resolves(undefined);
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            await vscode.commands.executeCommand('r.interactive.connect');
            sinon.assert.calledOnce(picker);
            const choices = (await picker.firstCall.args[0]) as (vscode.QuickPickItem & {
                manifest?: SessionManifest;
            })[];
            assert.ok(
                !choices.some((choice) => choice.manifest?.id === stale.id),
                'A saved idle status does not make a dead agent connectable',
            );
            for (const live of manifests) {
                const choice = choices.find((choice) => choice.manifest?.id === live.id);
                assert.ok(choice);
                assert.ok(
                    choice.description?.includes(`PID ${choice.manifest?.rPid ?? 'starting'}`),
                    'Identical session names must be distinguishable by PID',
                );
            }
            assert.ok(choices.some((choice) => choice.label.includes('New persistent R session')));
            assert.strictEqual(
                fs.readFileSync(path.join(storage, 'retained-history'), 'utf8'),
                'keep this history',
            );
            assert.ok(fs.existsSync(manifest));
            sinon.assert.notCalled(errors);
        } finally {
            picker.restore();
            errors.restore();
            fs.rmSync(storage, { recursive: true, force: true });
        }
    });
    test('an arf session chosen in the picker is adopted with the listing that found it', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const folders = ['first', 'second'].map((name, index) => ({
            uri: vscode.Uri.file(path.join(root, name)),
            name,
            index,
        }));
        const registry = path.join(root, 'listed-registry');
        const endpoint = path.join(root, 'listed-arf.sock');
        const cli = path.join(root, 'listing-arf');
        const fixtures = [...folders.map((folder) => folder.uri.fsPath), cli, endpoint];
        // The probe reads the session over HTTP. The agent's attach, which is
        // not HTTP, is then refused, so the agent fails to start.
        let attached = false;
        const server = createServer((_request, response) => {
            response.setHeader('Content-Type', 'application/json');
            response.end(
                JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    result: { pid: process.pid, session_id: 'listed-session' },
                }),
            );
        });
        server.on('clientError', (_error, socket) => {
            attached = true;
            socket.destroy();
        });
        const config = vscode.workspace.getConfiguration('r');
        const previousArf = config.inspect<string>('interactive.arfPath')?.globalValue;
        const previousSupervision = config.inspect<string>('interactive.supervision')?.globalValue;
        const previousRegistry = process.env.ARF_IPC_SESSIONS_DIR;
        const sandbox = sinon.createSandbox();
        const before = new Set(fs.readdirSync(root));
        let storage: string | undefined;
        try {
            folders.forEach((folder) => fs.mkdirSync(folder.uri.fsPath, { recursive: true }));
            // The arf CLI lists one session, and only from the registry it was given.
            const listing = JSON.stringify({
                sessions: [{ pid: process.pid, socket_path: endpoint }],
            });
            fs.writeFileSync(
                cli,
                `#!/bin/sh\nif [ "$ARF_IPC_SESSIONS_DIR" = ${shellQuote(registry)} ]; then\n  printf '%s\\n' ${shellQuote(listing)}\nelse\n  printf '{"sessions":[]}\\n'\nfi\n`,
                { mode: 0o700 },
            );
            await listenLocal(server, endpoint);
            let active: vscode.TextEditor | undefined;
            sandbox.stub(vscode.workspace, 'workspaceFolders').value(folders);
            sandbox
                .stub(vscode.workspace, 'getWorkspaceFolder')
                .callsFake((uri: vscode.Uri) =>
                    folders.find((folder) => uri.fsPath.startsWith(folder.uri.fsPath + path.sep)),
                );
            // No editor is active when the picker opens.
            sandbox.stub(vscode.window, 'activeTextEditor').get(() => active);
            sandbox.stub(vscode.window, 'showInputBox').resolves('Listed arf');
            sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
            sandbox.stub(vscode.window, 'showQuickPick').callsFake((async (items: unknown) => {
                const choices = (await items) as (vscode.QuickPickItem & { arf?: unknown })[];
                const listed = choices.find((choice) => choice.arf);
                assert.ok(listed, JSON.stringify(choices.map((choice) => choice.label)));
                // While the picker is open, the second folder becomes active,
                // and arf and its registry change.
                active = {
                    document: { uri: vscode.Uri.file(path.join(folders[1].uri.fsPath, 'a.R')) },
                } as vscode.TextEditor;
                await config.update(
                    'interactive.arfPath',
                    path.join(root, 'missing-arf'),
                    vscode.ConfigurationTarget.Global,
                );
                process.env.ARF_IPC_SESSIONS_DIR = path.join(root, 'other-registry');
                return listed;
            }) as never);
            await config.update('interactive.arfPath', cli, vscode.ConfigurationTarget.Global);
            await config.update(
                'interactive.supervision',
                'detached',
                vscode.ConfigurationTarget.Global,
            );
            process.env.ARF_IPC_SESSIONS_DIR = registry;
            const failure = await Promise.resolve(
                vscode.commands.executeCommand('r.interactive.connect'),
            ).then(
                () => undefined,
                (error: unknown) => error,
            );
            // The agent's storage is the new directory whose config names this session.
            const created = fs
                .readdirSync(root)
                .filter((entry) => !before.has(entry))
                .map((entry) => path.join(root, entry, 'config.json'))
                .filter((file) => fs.existsSync(file))
                .map((file) => ({
                    storage: path.dirname(file),
                    saved: JSON.parse(fs.readFileSync(file, 'utf8')) as AgentConfig,
                }))
                .filter((item) => item.saved.label === 'Listed arf');
            storage = created[0]?.storage;
            assert.strictEqual(created.length, 1, `${String(failure)}`);
            const saved = created[0].saved;
            const options = saved.backend?.options ?? {};
            assert.strictEqual(options.ownership, 'adopted');
            assert.strictEqual(options.arfSessionId, 'listed-session');
            assert.strictEqual(options.arfPath, cli);
            assert.strictEqual(options.arfDiscoveryDirectory, folders[0].uri.fsPath);
            assert.deepStrictEqual(options.arfRegistryEnvironment, {
                ...(process.env.XDG_CACHE_HOME
                    ? { XDG_CACHE_HOME: process.env.XDG_CACHE_HOME }
                    : {}),
                ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
                ARF_IPC_SESSIONS_DIR: registry,
            });
            // The agent started, failed at the attach, and has exited.
            assert.ok(attached, `The agent did not attach: ${String(failure)}`);
            const manifest = JSON.parse(
                fs.readFileSync(path.join(storage, 'manifest.json'), 'utf8'),
            ) as SessionManifest;
            assert.ok(manifest.startupError, JSON.stringify(manifest));
            await until(() => {
                try {
                    process.kill(manifest.agentPid, 0);
                    return false;
                } catch {
                    return true;
                }
            }, 'The agent that failed to start did not exit');
        } finally {
            sandbox.restore();
            if (previousRegistry === undefined) {
                delete process.env.ARF_IPC_SESSIONS_DIR;
            } else {
                process.env.ARF_IPC_SESSIONS_DIR = previousRegistry;
            }
            try {
                await config.update(
                    'interactive.arfPath',
                    previousArf,
                    vscode.ConfigurationTarget.Global,
                );
                await config.update(
                    'interactive.supervision',
                    previousSupervision,
                    vscode.ConfigurationTarget.Global,
                );
            } finally {
                await new Promise((resolve) => server.close(resolve));
                for (const entry of [...fixtures, ...(storage ? [storage] : [])]) {
                    fs.rmSync(entry, { recursive: true, force: true });
                }
            }
        }
    });
    test('opens native Interactive without Jupyter and executes through its R kernel', async () => {
        const created = sinon.spy(vscode.notebooks, 'createNotebookController');
        try {
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
            const native = created.returnValues.find(
                (value) => value.notebookType === 'interactive',
            );
            assert.ok(native);
            controller = native;
        } finally {
            created.restore();
        }
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook, 'Session notebook was opened');
        assert.strictEqual(
            notebook.notebookType,
            'interactive',
            'Native Interactive API is available',
        );
        const edit = new vscode.WorkspaceEdit();
        edit.set(notebook.uri, [
            vscode.NotebookEdit.insertCells(0, [
                new vscode.NotebookCellData(
                    vscode.NotebookCellKind.Code,
                    'editor_value <- 42; cat("editor-stream"); data.frame(x=1:3); plot(1:3)',
                    'r',
                ),
            ]),
        ]);
        await vscode.workspace.applyEdit(edit);
        await vscode.commands.executeCommand('notebook.cell.execute', {
            ranges: [{ start: 0, end: 1 }],
            document: notebook.uri,
        });
        await until(() =>
            notebook.getCells().some((cell) => cell.executionSummary?.success === true),
        );
        const items = notebook.cellAt(0).outputs.flatMap((output) => output.items);
        assert.ok(
            items.some((item) => Buffer.from(item.data).toString().includes('editor-stream')),
        );
        assert.ok(items.some((item) => item.mime === 'application/vnd.vscode-r.display+json'));
    });
    test('shows the error message alongside user calls in native cells and portable exports', async () => {
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const index = notebook.cellCount;
        const code =
            'error_inner <- function(x) sqrt(x); error_wrapper <- function(x) error_inner(x); error_wrapper("bad")';
        await vscode.commands.executeCommand('r.runSelection', code);
        await until(
            () =>
                notebook.cellCount > index &&
                notebook.cellAt(index).executionSummary?.success === false,
        );
        const cell = notebook.cellAt(index);
        const item = cell.outputs
            .flatMap((output) => output.items)
            .find((output) => output.mime === 'application/vnd.code.notebook.error');
        assert.ok(item);
        const error = JSON.parse(Buffer.from(item.data).toString()) as {
            name: string;
            message: string;
            stack: string;
        };
        assert.match(error.message, /non-numeric argument/);
        assert.ok(!code.includes(error.message), 'The call text alone cannot explain this failure');
        assert.ok(error.stack.startsWith(`R error: ${error.message}\n`));
        assert.ok(error.stack.includes('error_wrapper("bad")'));
        assert.ok(error.stack.includes('error_inner(x)'));
        assert.ok(!error.stack.includes('withCallingHandlers'));

        const format = sinon.stub(vscode.window, 'showQuickPick');
        const save = sinon.stub(vscode.window, 'showSaveDialog');
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            for (const extension of ['rnb', 'ipynb']) {
                const file = path.join(root, `error-message.${extension}`);
                format.resolves({ label: extension, format: extension } as vscode.QuickPickItem);
                save.resolves(vscode.Uri.file(file));
                await vscode.commands.executeCommand('r.interactive.export', notebook.uri);
                sinon.assert.notCalled(errors);
                if (extension === 'rnb') {
                    const restored = new InteractiveSerializer().deserializeNotebook(
                        fs.readFileSync(file),
                    );
                    const restoredError: vscode.NotebookCellOutputItem | undefined = restored.cells[
                        index
                    ].outputs
                        ?.flatMap((output) => output.items)
                        .find((output) => output.mime === item.mime);
                    assert.ok(restoredError);
                    assert.deepStrictEqual(
                        JSON.parse(Buffer.from(restoredError.data).toString()),
                        error,
                    );
                } else {
                    const exported = JSON.parse(fs.readFileSync(file, 'utf8')) as {
                        cells: {
                            outputs: { output_type: string; evalue: string; traceback: string[] }[];
                        }[];
                    };
                    const exportedError = exported.cells[index].outputs.find(
                        (output) => output.output_type === 'error',
                    );
                    assert.ok(exportedError);
                    assert.strictEqual(exportedError.evalue, error.message);
                    assert.strictEqual(exportedError.traceback.join('\n'), error.stack);
                }
            }
        } finally {
            format.restore();
            save.restore();
            errors.restore();
        }
    });
    test('Open Interactive Session without arguments opens the chosen session even when another is active', async () => {
        const picker = sinon.stub(vscode.window, 'showQuickPick').resolves({
            label: manifests[1].label,
            manifest: manifests[1],
        } as vscode.QuickPickItem);
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            await vscode.commands.executeCommand('r.interactive.open');
            sinon.assert.notCalled(errors);
            sinon.assert.calledOnce(picker);
            const choices = (await picker.firstCall.args[0]) as (vscode.QuickPickItem & {
                manifest?: SessionManifest;
            })[];
            for (const manifest of manifests) {
                assert.ok(choices.some((choice) => choice.manifest?.id === manifest.id));
            }
            assert.ok(
                vscode.workspace.notebookDocuments.some(
                    (document) => document.metadata.rSessionId === manifests[1].id,
                ),
            );
            await vscode.commands.executeCommand(
                'r.runSelection',
                'cat("selected through Open Interactive Session")',
            );
            const second = vscode.workspace.notebookDocuments.find(
                (document) => document.metadata.rSessionId === manifests[1].id,
            );
            assert.ok(second);
            await until(() =>
                second
                    .getCells()
                    .some(
                        (cell) =>
                            cell.executionSummary?.success === true &&
                            cell.document.getText() ===
                                'cat("selected through Open Interactive Session")',
                    ),
            );
        } finally {
            picker.restore();
            errors.restore();
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        }
    });

    test('the kernel button shows session identity, process details and live activity', async () => {
        const manifest = manifests[0];
        await vscode.commands.executeCommand('r.interactive.open', manifest);
        await until(() => controller.label === `arf: ${manifest.label} · idle`);
        assert.ok(controller.description?.includes(`PID ${manifest.rPid ?? ''}`));
        assert.ok(controller.detail?.includes(manifest.directory));
        assert.match(controller.description ?? '', /^R \d/);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const refreshed: string[] = [];
        const update = controller.updateNotebookAffinity.bind(controller);
        const sandbox = sinon.createSandbox();
        const affinity = sandbox
            .stub(controller, 'updateNotebookAffinity')
            .callsFake((notebook, value) => {
                assert.strictEqual(notebook.metadata.rSessionId, manifest.id);
                assert.strictEqual(value, vscode.NotebookControllerAffinity.Preferred);
                refreshed.push(controller.label);
                update(notebook, value);
            });
        const selectionEvents: boolean[] = [];
        const listener = controller.onDidChangeSelectedNotebooks((event) =>
            selectionEvents.push(event.selected),
        );
        try {
            await vscode.commands.executeCommand('r.runSelection', 'Sys.sleep(0.4)');
            await until(() => refreshed.some((label) => label.endsWith(' · busy')));
            await until(() => refreshed.at(-1)?.endsWith(' · idle') === true);
            assert.deepStrictEqual(
                selectionEvents,
                [],
                'Presentation refresh must not deselect the execution kernel',
            );
            // The kernel description includes the session age in whole minutes.
            // Render once at a fixed time and drain its pending affinity notification.
            const now = Date.now();
            sandbox.stub(Date, 'now').returns(now);
            const status = interactiveManager() as unknown as { updateStatus(): void };
            status.updateStatus();
            await new Promise<void>((resolve) => setImmediate(resolve));
            affinity.resetHistory();
            // Repeated unchanged status updates must not continually rebuild the picker.
            status.updateStatus();
            status.updateStatus();
            await new Promise<void>((resolve) => setImmediate(resolve));
            sinon.assert.notCalled(affinity);
        } finally {
            listener.dispose();
            sandbox.restore();
        }
    });

    test('opening the early manifest reports the backend failure after the agent disconnects', async () => {
        const initial: SessionManifest = {
            ...manifests[0],
            id: randomUUID(),
            generation: randomUUID(),
            status: 'starting',
            endpoint: localEndpoint(root, 'failed-start.sock'),
        };
        const storage = path.join(root, initial.id);
        fs.mkdirSync(storage);
        const failure =
            'The jgd backend could not load the following R packages: systemfonts. Install them in a library available to this R session.';
        fs.writeFileSync(
            path.join(storage, 'manifest.json'),
            JSON.stringify({ ...initial, startupError: failure }),
        );
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            await vscode.commands.executeCommand('r.interactive.open', initial);
            assert.deepStrictEqual(errors.firstCall.args, [`R Interactive: ${failure}`]);
        } finally {
            errors.restore();
        }
    });

    test('refreshes a controller opened during startup when R becomes ready', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const id = randomUUID();
        const ready = path.join(root, 'release-startup');
        const arf = resolveExecutable(process.env.ARF_PATH ?? 'arf', root);
        assert.ok(arf);
        const delayedArf = path.join(root, 'delayed-arf');
        fs.writeFileSync(
            delayedArf,
            `#!/bin/sh\nwhile [ ! -f ${shellQuote(ready)} ]; do sleep 0.02; done\nexec ${shellQuote(arf)} "$@"\n`,
            { mode: 0o700 },
        );
        const config = JSON.parse(
            fs.readFileSync(path.join(root, manifests[0].id, 'config.json'), 'utf8'),
        ) as AgentConfig;
        const agent = new SessionAgent({
            ...config,
            id,
            generation: randomUUID(),
            label: 'Delayed startup',
            storage: path.join(root, id),
            arfPath: delayedArf,
        });
        const created = sinon.spy(vscode.notebooks, 'createNotebookController');
        const starting = agent.start();
        let affinity: sinon.SinonSpy | undefined;
        try {
            const manifestFile = path.join(root, id, 'manifest.json');
            await until(() => fs.existsSync(manifestFile));
            const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as SessionManifest;
            await vscode.commands.executeCommand('r.interactive.open', manifest);
            const native = created.returnValues.find(
                (value) => value.notebookType === 'interactive',
            );
            assert.ok(native);
            assert.match(native.label, / · starting$/);
            await new Promise<void>((resolve) => setImmediate(resolve));
            affinity = sinon.spy(native, 'updateNotebookAffinity');
            fs.writeFileSync(ready, 'ready');
            await starting;
            await until(() => native.label.endsWith(' · idle') && !!affinity?.called);
            assert.match(native.description ?? '', /^R \d.*PID \d/);
            // Selection must still execute in this same session after the refresh.
            await vscode.commands.executeCommand('r.runSelection', 'cat("startup refreshed")');
            const notebook = vscode.workspace.notebookDocuments.find(
                (doc) => doc.metadata.rSessionId === id,
            );
            assert.ok(notebook);
            await until(() =>
                notebook.getCells().some((cell) => cell.executionSummary?.success === true),
            );
            await vscode.commands.executeCommand('r.interactive.detach', notebook.uri);
        } finally {
            fs.writeFileSync(ready, 'ready');
            await starting.catch(() => undefined);
            affinity?.restore();
            created.restore();
            const notebook = vscode.workspace.notebookDocuments.find(
                (doc) => doc.metadata.rSessionId === id,
            );
            if (notebook) {
                await vscode.commands.executeCommand('r.interactive.detach', notebook.uri);
                // Detached native tabs remain open. Remove this fixture's association
                // so later tests cannot mistake it for a newly created live session.
                const edit = new vscode.WorkspaceEdit();
                edit.set(notebook.uri, [
                    vscode.NotebookEdit.updateNotebookMetadata({
                        rSessionId: null,
                        rGeneration: null,
                    }),
                ]);
                await vscode.workspace.applyEdit(edit);
                await until(() => !notebook.metadata.rSessionId);
            }
            await agent.close();
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        }
    });
    test('a takeover while the notebook is still opening closes this window’s jdv listener', async () => {
        const id = randomUUID();
        const config = JSON.parse(
            fs.readFileSync(path.join(root, manifests[0].id, 'config.json'), 'utf8'),
        ) as AgentConfig;
        const agent = new SessionAgent({
            ...config,
            id,
            generation: randomUUID(),
            label: 'Takeover while opening',
            storage: path.join(root, id),
        });
        const manifest = await agent.start();
        const leaseAddress = () =>
            (agent as unknown as { lease?: { jdv?: { address: string } } }).lease?.jdv?.address;
        // Connecting claims control before the notebook opens; hold it there.
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
            release = resolve;
        });
        let opening = false;
        const execute = sinon.stub(vscode.commands, 'executeCommand').callThrough();
        execute.withArgs('interactive.open').callsFake(async (...args: unknown[]) => {
            opening = true;
            await released;
            return execute.wrappedMethod.apply(vscode.commands, args as [string, ...unknown[]]);
        });
        const other = new AgentClient(manifest);
        let open: Thenable<unknown> | undefined;
        try {
            open = vscode.commands.executeCommand('r.interactive.open', manifest);
            await until(() => opening);
            const address = leaseAddress();
            assert.ok(address, 'The opening window claims control with its jdv listener');
            const pipePrefix = 'npipe:////./pipe/';
            const socketPath = address.startsWith(pipePrefix)
                ? `\\\\.\\pipe\\${address.slice(pipePrefix.length)}`
                : address;
            const listening = () =>
                new Promise<boolean>((resolve) => {
                    const socket = net.createConnection(socketPath);
                    socket.once('connect', () => {
                        socket.destroy();
                        resolve(true);
                    });
                    socket.once('error', () => resolve(false));
                });
            assert.strictEqual(await listening(), true, 'The jdv listener accepts connections');
            await other.connect({ claim: false });
            assert.strictEqual(await claimControl(other, { force: true }), true);
            const deadline = Date.now() + 5000;
            while ((await listening()) && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
            assert.strictEqual(
                await listening(),
                false,
                'A window that lost control keeps no jdv listener for the session',
            );
        } finally {
            release();
            await Promise.resolve(open).catch(() => undefined);
            execute.restore();
            other.close();
            const notebook = vscode.workspace.notebookDocuments.find(
                (doc) => doc.metadata.rSessionId === id,
            );
            if (notebook) {
                await vscode.commands.executeCommand('r.interactive.detach', notebook.uri);
                const edit = new vscode.WorkspaceEdit();
                edit.set(notebook.uri, [
                    vscode.NotebookEdit.updateNotebookMetadata({
                        rSessionId: null,
                        rGeneration: null,
                    }),
                ]);
                await vscode.workspace.applyEdit(edit);
                await until(() => !notebook.metadata.rSessionId);
            }
            await agent.close();
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        }
    });
    test('restores native tabs with execution identities, outputs and draft positions intact', async () => {
        // Load the activated bundle's context/constructor, so execution routing and
        // command registration use the same module instances as the real extension.
        const context = bundleContext();
        const manager = interactiveManager(context) as InteractiveManager;
        assert.ok(manager);
        const Manager = (
            Object.getPrototypeOf(manager) as { constructor: typeof InteractiveManager }
        ).constructor;
        for (const manifest of manifests) {
            await vscode.commands.executeCommand('r.interactive.open', manifest);
        }
        const notebooks = manifests.map((manifest) => {
            const notebook = vscode.workspace.notebookDocuments.find(
                (doc) => doc.metadata.rSessionId === manifest.id,
            );
            assert.ok(notebook);
            return notebook;
        });
        const originalUris = notebooks.map((notebook) => notebook.uri.toString());
        const groupCount = vscode.window.tabGroups.all.length;
        const saved = context.workspaceState.get<{ id: string; notebookUri: string }[]>(
            'r.interactive.connections',
            [],
        );
        for (let i = 0; i < manifests.length; i++) {
            assert.strictEqual(
                saved.find((item) => item.id === manifests[i].id)?.notebookUri,
                originalUris[i],
            );
        }
        await vscode.commands.executeCommand('r.runSelection', 'survives_editor_reload <- 73');
        await until(() =>
            notebooks[1]
                .getCells()
                .some(
                    (cell) =>
                        cell.document.getText() === 'survives_editor_reload <- 73' &&
                        cell.executionSummary?.success,
                ),
        );
        const inputResult = await vscode.commands.executeCommand<{ inputUri: vscode.Uri }>(
            'interactive.open',
            { preserveFocus: true },
            notebooks[0].uri,
        );
        const originalInput = await vscode.workspace.openTextDocument(inputResult.inputUri);
        // Include invisible assignments and repeated commands: neither output presence
        // nor a set of source strings is enough to distinguish executions from drafts.
        for (const code of [
            '1:10',
            'mtcars',
            'reload_list <- list(a = 1, b = rnorm(10))',
            'reload_list',
            'reload_model <- lm(mpg ~ wt + hp, data = mtcars)',
            'summary(reload_model)',
            '1:10',
            'plot(reload_model)',
        ]) {
            const index = notebooks[0].cellCount;
            const edit = new vscode.WorkspaceEdit();
            edit.replace(
                originalInput.uri,
                new vscode.Range(0, 0, originalInput.lineCount, 0),
                code,
            );
            await vscode.workspace.applyEdit(edit);
            await vscode.commands.executeCommand('interactive.execute', notebooks[0].uri);
            await until(
                () =>
                    notebooks[0].cellCount > index &&
                    notebooks[0].cellAt(index).executionSummary?.success === true,
            );
        }
        const editedCell = notebooks[0]
            .getCells()
            .find((cell) => cell.document.getText() === 'mtcars');
        assert.ok(editedCell);
        const draft = new vscode.WorkspaceEdit();
        draft.replace(
            editedCell.document.uri,
            new vscode.Range(0, 0, editedCell.document.lineCount, 0),
            'mtcars # edited after execution',
        );
        const middleIndex = editedCell.index + 1;
        draft.set(notebooks[0].uri, [
            vscode.NotebookEdit.insertCells(middleIndex, [
                new vscode.NotebookCellData(vscode.NotebookCellKind.Code, '1:10', 'r'),
                new vscode.NotebookCellData(
                    vscode.NotebookCellKind.Code,
                    '# unfinished middle draft',
                    'r',
                ),
            ]),
            vscode.NotebookEdit.insertCells(notebooks[0].cellCount, [
                new vscode.NotebookCellData(
                    vscode.NotebookCellKind.Code,
                    '# unfinished notebook draft',
                    'r',
                ),
            ]),
        ]);
        draft.replace(
            originalInput.uri,
            new vscode.Range(0, 0, originalInput.lineCount, 0),
            '# unfinished input',
        );
        await vscode.workspace.applyEdit(draft);
        const contents = (notebook: vscode.NotebookDocument): unknown =>
            notebook.getCells().map((cell) => ({
                kind: cell.kind,
                value: cell.document.getText(),
                language: cell.document.languageId,
                executionId: cell.metadata.rExecutionId as string | undefined,
                summary: {
                    executionOrder: cell.executionSummary?.executionOrder,
                    success: cell.executionSummary?.success,
                },
                outputs: cell.outputs.map((output) =>
                    output.items.map((item) => ({
                        mime: item.mime,
                        data: Buffer.from(item.data).toString('base64'),
                    })),
                ),
            }));
        const before = notebooks.map(contents);
        manager.dispose();
        context.subscriptions.splice(context.subscriptions.indexOf(manager), 1);
        assert.deepStrictEqual(
            context.workspaceState.get('r.interactive.connections'),
            saved,
            'Shutdown must retain saved connections',
        );
        // Round-trip through VS Code's actual native serializer, which drops
        // top-level custom metadata (and preserves only IPython metadata).
        const reset = new vscode.WorkspaceEdit();
        for (const notebook of notebooks) {
            const data = new vscode.NotebookData(
                notebook.getCells().map((cell) => {
                    const data = new vscode.NotebookCellData(
                        cell.kind,
                        cell.document.getText(),
                        cell.document.languageId,
                    );
                    data.metadata = cell.metadata;
                    data.executionSummary = cell.executionSummary;
                    data.outputs = [...cell.outputs];
                    return data;
                }),
            );
            data.metadata = notebook.metadata;
            const ipynb = await vscode.extensions
                .getExtension<{ exportNotebook(data: vscode.NotebookData): Promise<string> }>(
                    'vscode.ipynb',
                )
                ?.activate();
            assert.ok(ipynb);
            const bytes = Buffer.from(await ipynb.exportNotebook(data));
            const restored = await vscode.commands.executeCommand<vscode.NotebookData>(
                'vscode.executeDataToNotebook',
                'interactive',
                bytes,
            );
            assert.ok(restored.cells.every((cell) => !cell.metadata?.rExecutionId));
            assert.deepStrictEqual(
                restored.cells.map(
                    (cell) =>
                        (cell.metadata?.metadata as Record<string, unknown> | undefined)
                            ?.rExecutionId,
                ),
                notebook.getCells().map((cell) => cell.metadata.rExecutionId as string | undefined),
                'Execution IDs must survive the native serializer',
            );
            assert.ok(restored.cells.every((cell) => cell.languageId === 'r'));
            reset.set(notebook.uri, [
                vscode.NotebookEdit.replaceCells(
                    new vscode.NotebookRange(0, notebook.cellCount),
                    restored.cells,
                ),
                vscode.NotebookEdit.updateNotebookMetadata({
                    ...restored.metadata,
                    rSessionId: null,
                    rGeneration: null,
                }),
            ]);
        }
        await vscode.workspace.applyEdit(reset);
        await until(() => notebooks.every((notebook) => !notebook.metadata.rSessionId));
        const created = sinon.spy(vscode.notebooks, 'createNotebookController');
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            const restoredManager = new Manager(context, registeredSessionFiles(context));
            context.subscriptions.push(restoredManager);
            await until(() =>
                notebooks.every((notebook, i) => notebook.metadata.rSessionId === manifests[i].id),
            );
            await Promise.all(manifests.map((manifest) => restoredManager.open(manifest)));
            assert.deepStrictEqual(
                notebooks.map(contents),
                before,
                'Reload must preserve cell order, code, language, execution summaries and outputs',
            );
            for (const index of [middleIndex, middleIndex + 1]) {
                const cell = notebooks[0].cellAt(index);
                assert.strictEqual(
                    cell.metadata.rExecutionId,
                    undefined,
                    'A middle draft must remain unexecuted',
                );
                assert.deepStrictEqual(cell.outputs, []);
            }
            assert.strictEqual(notebooks[0].cellAt(middleIndex).document.getText(), '1:10');
            assert.strictEqual(
                notebooks[0].cellAt(middleIndex + 1).document.getText(),
                '# unfinished middle draft',
            );
            assert.strictEqual(originalInput.getText(), '# unfinished input');
            const native = created.returnValues.find(
                (item) => item.notebookType === 'interactive' && item.id.includes(manifests[0].id),
            );
            assert.ok(native);
            controller = native;
            await vscode.commands.executeCommand('r.interactive.open', manifests[1]);
            // Execute in that native input explicitly: preserved source/input focus
            // can legitimately remain bound to another session after a background open.
            const result = await vscode.commands.executeCommand<{ inputUri: vscode.Uri }>(
                'interactive.open',
                { preserveFocus: true },
                notebooks[1].uri,
            );
            const input = await vscode.workspace.openTextDocument(result.inputUri);
            const code = new vscode.WorkspaceEdit();
            code.replace(
                input.uri,
                new vscode.Range(0, 0, input.lineCount, 0),
                'stopifnot(survives_editor_reload == 73)',
            );
            await vscode.workspace.applyEdit(code);
            await vscode.commands.executeCommand('interactive.execute', notebooks[1].uri);
            await until(() =>
                notebooks[1]
                    .getCells()
                    .some(
                        (cell) =>
                            cell.document.getText() === 'stopifnot(survives_editor_reload == 73)' &&
                            cell.executionSummary?.success,
                    ),
            );
            assert.strictEqual(
                vscode.window.tabGroups.all.length,
                groupCount,
                'Restoration must reuse existing editor groups',
            );
            for (let i = 0; i < manifests.length; i++) {
                const matching = vscode.workspace.notebookDocuments.filter(
                    (doc) => doc.metadata.rSessionId === manifests[i].id,
                );
                assert.deepStrictEqual(
                    matching.map((doc) => doc.uri.toString()),
                    [originalUris[i]],
                );
                const item = restoredManager.getTreeItem(manifests[i]);
                assert.match(treeTooltip(item), /Connection: Connected · controlling/);
                assert.match(treeTooltip(item), /Process supervision: Independent process/);
                assert.match(String(item.description), / · (<1m|\d+[mhd])/);
                assert.match(treeTooltip(item), /Started: /);
                assert.ok(!treeTooltip(item).includes('detached'));
            }
            sinon.assert.notCalled(errors);
        } finally {
            created.restore();
            errors.restore();
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        }
    });
    test('refreshes session tree connection and control details after reconnect and Take Control', async () => {
        const manager = interactiveManager() as InteractiveManager;
        const view = (
            manager as unknown as { views: Map<string, { client: AgentClient }> }
        ).views.get(`${manifests[0].id}:${manifests[0].generation}`);
        assert.ok(view);
        let refreshes = 0;
        const listener = manager.onDidChangeTreeData(() => refreshes++);
        const other = new AgentClient(manifests[0]);
        try {
            await other.connect();
            await claimControl(other, { force: true });
            await view.client.connect();
            assert.ok(
                refreshes > 0,
                'Connecting updates the session tree even without a state event',
            );
            assert.match(
                treeTooltip(manager.getTreeItem(manifests[0])),
                /Connection: Connected · observing/,
            );
            refreshes = 0;
            await vscode.commands.executeCommand('r.interactive.takeControl', manifests[0]);
            assert.ok(refreshes > 0, 'Taking control updates the tree immediately');
            assert.match(
                treeTooltip(manager.getTreeItem(manifests[0])),
                /Connection: Connected · controlling/,
            );
            view.client.close();
            assert.match(
                treeTooltip(manager.getTreeItem(manifests[0])),
                /Connection: Disconnected/,
            );
        } finally {
            other.close();
            await view.client.connect();
            await view.client.subscribe(0);
            listener.dispose();
        }
    });
    test('answers jdv/address from an existing protocol 1 Interactive session', async () => {
        const manifest = manifests[0];
        await vscode.commands.executeCommand('r.interactive.open', manifest);
        const manager = interactiveManager() as unknown as {
            views: Map<string, { client: AgentClient }>;
            clientRequest(
                view: { client: AgentClient },
                data: Record<string, unknown>,
            ): Promise<void>;
        };
        const view = manager.views.get(`${manifest.id}:${manifest.generation}`);
        assert.ok(view?.client.control);
        const request = sinon.stub(view.client, 'request');
        const reply = request.withArgs('clientReply').resolves();
        try {
            await manager.clientRequest(view, { id: 1, method: 'jdv/address' });
            sinon.assert.calledOnce(reply);
            const [, response] = reply.firstCall.args;
            assert.ok((response?.result as { address?: string } | undefined)?.address);
        } finally {
            request.restore();
        }
    });
    test('observer execution consistently reports errors from native input, cells and source commands', async () => {
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const manager = interactiveManager() as InteractiveManager;
        const view = (
            manager as unknown as {
                views: Map<
                    string,
                    {
                        client: AgentClient;
                        controller: vscode.NotebookController;
                        notebook: vscode.NotebookDocument;
                    }
                >;
            }
        ).views.get(`${manifests[0].id}:${manifests[0].generation}`);
        assert.ok(view);
        const other = new AgentClient(manifests[0]);
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            await other.connect();
            await claimControl(other, { force: true });
            const before = (await other.snapshot()).executions.length;
            // Test both a stale local lease and an already-known observer.
            for (const stale of [true, false]) {
                view.client.control = stale;
                const edit = new vscode.WorkspaceEdit();
                edit.set(view.notebook.uri, [
                    vscode.NotebookEdit.insertCells(view.notebook.cellCount, [
                        new vscode.NotebookCellData(
                            vscode.NotebookCellKind.Code,
                            'stop("observer must not execute")',
                            'r',
                        ),
                    ]),
                ]);
                await vscode.workspace.applyEdit(edit);
                const count = errors.callCount;
                await view.controller.executeHandler(
                    [view.notebook.cellAt(view.notebook.cellCount - 1)],
                    view.notebook,
                    view.controller,
                );
                assert.strictEqual(errors.callCount, count + 1);
                assert.match(errors.lastCall.args[0], /observing.*[Tt]ake [Cc]ontrol/);
            }
            const input = await vscode.commands.executeCommand<{ inputUri: vscode.Uri }>(
                'interactive.open',
                { preserveFocus: false },
                view.notebook.uri,
            );
            const document = await vscode.workspace.openTextDocument(input.inputUri);
            const edit = new vscode.WorkspaceEdit();
            edit.replace(
                document.uri,
                new vscode.Range(
                    document.positionAt(0),
                    document.positionAt(document.getText().length),
                ),
                'stop("native observer")',
            );
            await vscode.workspace.applyEdit(edit);
            const count = errors.callCount;
            await vscode.commands.executeCommand('interactive.execute', view.notebook.uri);
            await until(() => errors.callCount === count + 1);
            await vscode.commands.executeCommand('r.runSelection', 'stop("source observer")');
            assert.strictEqual(errors.callCount, count + 2);
            assert.strictEqual((await other.snapshot()).executions.length, before);
        } finally {
            errors.restore();
            other.close();
            await vscode.commands.executeCommand('r.interactive.takeControl', manifests[0]);
        }
    });
    test('a session that disappears after selection reports a useful recovery message', async () => {
        const stale = {
            ...manifests[0],
            id: randomUUID(),
            label: 'Closed session',
            endpoint: path.join(root, 'missing.sock'),
        };
        const picker = sinon
            .stub(vscode.window, 'showQuickPick')
            .resolves({ label: stale.label, manifest: stale } as vscode.QuickPickItem);
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        const count = vscode.workspace.notebookDocuments.length;
        try {
            await vscode.commands.executeCommand('r.interactive.connect');
            sinon.assert.calledOnce(errors);
            assert.match(errors.firstCall.args[0], /Closed session.*no longer available/);
            assert.match(errors.firstCall.args[0], /Refresh the session list/);
            assert.ok(!errors.firstCall.args[0].includes('ENOENT'));
            assert.strictEqual(vscode.workspace.notebookDocuments.length, count);
        } finally {
            picker.restore();
            errors.restore();
        }
    });
    test('lints Interactive cells and clears diagnostics after an edit', async function () {
        this.timeout(timeoutWithLanguageServerWaits(2));
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const edit = new vscode.WorkspaceEdit();
        edit.set(notebook.uri, [
            vscode.NotebookEdit.insertCells(notebook.cellCount, [
                new vscode.NotebookCellData(
                    vscode.NotebookCellKind.Code,
                    'diagnostic_value<-1\n',
                    'r',
                ),
            ]),
        ]);
        await vscode.workspace.applyEdit(edit);
        const document = notebook.cellAt(notebook.cellCount - 1).document;
        await untilDiagnostics(document, (items) => items.length > 0, 'lint diagnostics');
        const diagnostics = vscode.languages.getDiagnostics(document.uri);
        assert.ok(
            !diagnostics.some((item) => item.message.includes('Failed to run diagnostics')),
            JSON.stringify(diagnostics),
        );
        assert.ok(diagnostics.some((item) => item.message.includes('spaces around')));
        const fix = new vscode.WorkspaceEdit();
        fix.replace(
            document.uri,
            new vscode.Range(0, 0, document.lineCount, 0),
            'diagnostic_value <- 1\n',
        );
        await vscode.workspace.applyEdit(fix);
        await untilDiagnostics(document, (items) => items.length === 0, 'diagnostics to clear');
    });
    test('namespace linters work on virtual cells and diagnostics keep their cell identity', async function () {
        this.timeout(timeoutWithLanguageServerWaits(2));
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const index = notebook.cellCount;
        const edit = new vscode.WorkspaceEdit();
        edit.set(notebook.uri, [
            vscode.NotebookEdit.insertCells(index, [
                new vscode.NotebookCellData(
                    vscode.NotebookCellKind.Code,
                    'base::sum(1:3)\nnamespace_value<-1\n',
                    'r',
                ),
                new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'base::sum(1:3)\n', 'r'),
            ]),
        ]);
        await vscode.workspace.applyEdit(edit);
        const bad = notebook.cellAt(index).document,
            good = notebook.cellAt(index + 1).document;
        await untilDiagnostics(bad, (items) => items.length > 0, 'lint diagnostics');
        const diagnostics = vscode.languages.getDiagnostics(bad.uri);
        assert.ok(
            !diagnostics.some((item) => item.message.includes('Failed to run diagnostics')),
            JSON.stringify(diagnostics),
        );
        assert.ok(
            diagnostics.some(
                (item) => item.message.includes('spaces around') && item.range.start.line === 1,
            ),
        );
        assert.deepStrictEqual(vscode.languages.getDiagnostics(good.uri), []);
        const fix = new vscode.WorkspaceEdit();
        fix.replace(
            bad.uri,
            new vscode.Range(0, 0, bad.lineCount, 0),
            'base::sum(1:3)\nnamespace_value <- 1\n',
        );
        await vscode.workspace.applyEdit(fix);
        await untilDiagnostics(bad, (items) => items.length === 0, 'diagnostics to clear');
    });

    test('lints the Interactive input before execution', async function () {
        this.timeout(timeoutWithLanguageServerWaits(2));
        const document = vscode.workspace.textDocuments.find(
            (doc) => doc.uri.scheme === 'vscode-interactive-input' && doc.languageId === 'r',
        );
        assert.ok(document);
        // Later tests share this input; never leave the lint fixture behind.
        try {
            const edit = new vscode.WorkspaceEdit();
            edit.replace(
                document.uri,
                new vscode.Range(0, 0, document.lineCount, 0),
                'input_value<-1\n',
            );
            await vscode.workspace.applyEdit(edit);
            await untilDiagnostics(
                document,
                (items) =>
                    items.some(
                        (item) =>
                            item.message.includes('spaces around') ||
                            item.message.includes('Failed to run diagnostics'),
                    ),
                'lint diagnostics',
            );
            const diagnostics = vscode.languages.getDiagnostics(document.uri);
            assert.ok(
                !diagnostics.some((item) => item.message.includes('Failed to run diagnostics')),
                JSON.stringify(diagnostics),
            );
            assert.ok(diagnostics.some((item) => item.message.includes('spaces around')));
            const clear = new vscode.WorkspaceEdit();
            clear.replace(
                document.uri,
                new vscode.Range(0, 0, document.lineCount, 0),
                'input_value <- 1\n',
            );
            await vscode.workspace.applyEdit(clear);
            await untilDiagnostics(document, (items) => items.length === 0, 'diagnostics to clear');
        } finally {
            const reset = new vscode.WorkspaceEdit();
            reset.delete(document.uri, new vscode.Range(0, 0, document.lineCount, 0));
            await vscode.workspace.applyEdit(reset);
        }
    });
    test('formats typed Interactive input with its language server and preserves the cursor', async function () {
        this.timeout(timeoutWithLanguageServerWaits(2));
        const settings = vscode.workspace.getConfiguration('editor', { languageId: 'r' });
        const previous = settings.inspect<boolean>('formatOnType')?.globalLanguageValue;
        await settings.update('formatOnType', true, vscode.ConfigurationTarget.Global, true);
        try {
            const manifest = manifests[0];
            await vscode.commands.executeCommand('r.interactive.open', manifest);
            const notebook = vscode.workspace.notebookDocuments.find(
                (doc) => doc.metadata.rSessionId === manifest.id,
            );
            assert.ok(notebook);
            const opened = await vscode.commands.executeCommand<{ inputUri: vscode.Uri }>(
                'interactive.open',
                { preserveFocus: false },
                notebook.uri,
            );
            await vscode.commands.executeCommand('interactive.input.focus');
            await until(
                () =>
                    vscode.window.activeTextEditor?.document.uri.toString() ===
                    opened.inputUri.toString(),
            );
            const editor = vscode.window.activeTextEditor!;
            const document = editor.document,
                original = document.getText(),
                originalOptions = editor.options;
            editor.options = { tabSize: 2, insertSpaces: true };
            // This integration case intentionally verifies languageserver;
            // independent-provider behavior is tested with the built-in LSP off.
            await until(
                () =>
                    languageService().clients.get(opened.inputUri.toString())?.isRunning() === true,
                'Timed out waiting for the Interactive input language client to start',
                languageServerWaitMs,
            );
            // Current servers register formatting dynamically after initialize;
            // the active provider also covers servers with static capabilities.
            await until(
                () =>
                    languageService()
                        .clients.get(opened.inputUri.toString())
                        ?.getFeature(DocumentOnTypeFormattingRequest.method)
                        .getProvider(document) !== undefined,
                'languageserver must register on-type formatting for the Interactive input',
                languageServerWaitMs,
            );
            try {
                for (const [text, ch, formatted] of [
                    ['typed_value<-sum(1,2', ')', 'typed_value <- sum(1, 2)'],
                    ['typed_value<-x[1', ']', 'typed_value <- x[1]'],
                    ['if(TRUE){typed_value<-1', '}', 'if (TRUE) {\n  typed_value <- 1\n}'],
                    ['typed_value<-1', '\n', 'typed_value <- 1\n'],
                    ['if(TRUE){', '\n', 'if (TRUE) {\n  '],
                ]) {
                    const expected = formatted.replace(/\n/g, documentEol(document));
                    await editor.edit((builder) =>
                        builder.replace(new vscode.Range(0, 0, document.lineCount, 0), text),
                    );
                    const end = document.positionAt(document.getText().length);
                    editor.selection = new vscode.Selection(end, end);
                    // The type command targets keyboard focus, which may have moved
                    // while the client registered its formatting provider.
                    await vscode.commands.executeCommand('interactive.input.focus');
                    await vscode.commands.executeCommand('type', { text: ch });
                    await until(
                        () => document.getText() === expected,
                        () =>
                            `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(document.getText())}`,
                    );
                    // VS Code sends selection updates after the document change.
                    await until(
                        () =>
                            editor.selection.isEmpty &&
                            document.offsetAt(editor.selection.active) === expected.length,
                        () =>
                            `Expected cursor at ${expected.length} after formatting, got ${document.offsetAt(editor.selection.active)}`,
                    );
                    if (ch === ')') {
                        await vscode.commands.executeCommand('undo');
                        await until(() => document.getText() === text);
                    }
                }
                for (const [text, expected] of [
                    ['(1+1)', '(1 + 1)'],
                    ['typed_value<-sum(1,2)', 'typed_value <- sum(1, 2)'],
                ]) {
                    await editor.edit((builder) =>
                        builder.replace(new vscode.Range(0, 0, document.lineCount, 0), ''),
                    );
                    editor.selection = new vscode.Selection(0, 0, 0, 0);
                    for (const ch of text) {
                        await vscode.commands.executeCommand('type', { text: ch });
                    }
                    await until(
                        () => document.getText() === expected,
                        () =>
                            `Typing with auto-closing brackets produced ${JSON.stringify(document.getText())}`,
                    );
                    await until(
                        () =>
                            editor.selection.isEmpty &&
                            document.offsetAt(editor.selection.active) === expected.length,
                        () =>
                            `Expected cursor at ${expected.length} after formatting, got ${document.offsetAt(editor.selection.active)}`,
                    );
                }
            } finally {
                await editor.edit((builder) =>
                    builder.replace(new vscode.Range(0, 0, document.lineCount, 0), original),
                );
                editor.options = originalOptions;
            }
        } finally {
            await settings.update(
                'formatOnType',
                previous,
                vscode.ConfigurationTarget.Global,
                true,
            );
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        }
    });
    test('provides live function hover in Interactive inputs as well as source documents', async () => {
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const index = notebook.cellCount;
        const edit = new vscode.WorkspaceEdit();
        edit.set(notebook.uri, [
            vscode.NotebookEdit.insertCells(index, [
                new vscode.NotebookCellData(
                    vscode.NotebookCellKind.Code,
                    'interactive_signature <- function(x, y) x + y',
                    'r',
                ),
            ]),
        ]);
        await vscode.workspace.applyEdit(edit);
        await vscode.commands.executeCommand('notebook.cell.execute', {
            ranges: [{ start: index, end: index + 1 }],
            document: notebook.uri,
        });
        await until(() => notebook.cellAt(index).executionSummary?.success === true);
        const workspace = workspaceProvider();
        const expectedOwner = `${manifests[0].id}:${manifests[0].generation}`;
        const state = (): string =>
            JSON.stringify({
                expectedOwner,
                actualOwner: workspace.owner?.sessionId,
                function: workspace.data?.globalenv.interactive_signature,
            });
        await until(
            () => workspace.owner?.sessionId === expectedOwner,
            () => `Timed out waiting for Interactive owner: ${state()}`,
        );
        await until(
            () =>
                workspace.owner?.sessionId === expectedOwner &&
                workspace.data?.globalenv.interactive_signature?.type === 'closure',
            () => `Timed out waiting for Interactive workspace snapshot: ${state()}`,
        );
        const result = await vscode.commands.executeCommand<{ inputUri: vscode.Uri }>(
            'interactive.open',
            { preserveFocus: true },
            notebook.uri,
        );
        const input = await vscode.workspace.openTextDocument(result.inputUri);
        const previous = input.getText();
        const text = new vscode.WorkspaceEdit();
        text.replace(
            input.uri,
            new vscode.Range(0, 0, input.lineCount, 0),
            'interactive_signature',
        );
        await vscode.workspace.applyEdit(text);
        try {
            const source = await vscode.workspace.openTextDocument({
                language: 'r',
                content: 'interactive_signature',
            });
            for (const document of [source, input]) {
                const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
                    'vscode.executeHoverProvider',
                    document.uri,
                    new vscode.Position(0, 3),
                );
                const text = hovers
                    .flatMap((hover) =>
                        hover.contents.map((content) =>
                            typeof content === 'string' ? content : content.value,
                        ),
                    )
                    .join('\n');
                assert.ok(
                    text.includes('function (x, y)'),
                    `Missing live function hover in ${document.uri.scheme}: ${text}`,
                );
            }
        } finally {
            const reset = new vscode.WorkspaceEdit();
            reset.replace(input.uri, new vscode.Range(0, 0, input.lineCount, 0), previous);
            await vscode.workspace.applyEdit(reset);
        }
    });
    test('keeps blank Interactive prompts free of diagnostics while still linting nonempty input', async function () {
        this.timeout(timeoutWithLanguageServerWaits(4));
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const result = await vscode.commands.executeCommand<{ inputUri: vscode.Uri }>(
            'interactive.open',
            { preserveFocus: true },
            notebook.uri,
        );
        const document = await vscode.workspace.openTextDocument(result.inputUri);
        const previous = document.getText();
        const replace = async (text: string): Promise<void> => {
            const edit = new vscode.WorkspaceEdit();
            edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), text);
            await vscode.workspace.applyEdit(edit);
        };
        try {
            // Expression diagnostics also work with lintr versions that filter
            // file-level whitespace lints for synthetic document paths.
            await replace('input_value<-2\n');
            await untilDiagnostics(
                document,
                (items) => items.some((item) => item.message.includes('spaces around')),
                'lint diagnostics',
            );
            await replace(' \n\t\n');
            await untilDiagnostics(document, (items) => items.length === 0, 'diagnostics to clear');
            // Let the server publish its whitespace diagnostics after the immediate clear.
            await new Promise((resolve) => setTimeout(resolve, 1500));
            assert.deepStrictEqual(vscode.languages.getDiagnostics(document.uri), []);
            await replace('input_value<-1\n');
            await untilDiagnostics(
                document,
                (items) => items.some((item) => item.message.includes('spaces around')),
                'lint diagnostics',
            );
            await replace('');
            await untilDiagnostics(document, (items) => items.length === 0, 'diagnostics to clear');
        } finally {
            await replace(previous);
        }
    });
    test('uses each input owner for parameter hints and keeps live signatures available while R is busy', async () => {
        const inputs: vscode.TextDocument[] = [];
        const previous: string[] = [];
        const notebooks: vscode.NotebookDocument[] = [];
        const replace = async (document: vscode.TextDocument, code: string): Promise<void> => {
            const edit = new vscode.WorkspaceEdit();
            edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), code);
            await vscode.workspace.applyEdit(edit);
        };
        const execute = async (
            notebook: vscode.NotebookDocument,
            code: string,
            wait = true,
        ): Promise<void> => {
            const index = notebook.cellCount;
            const edit = new vscode.WorkspaceEdit();
            edit.set(notebook.uri, [
                vscode.NotebookEdit.insertCells(index, [
                    new vscode.NotebookCellData(vscode.NotebookCellKind.Code, code, 'r'),
                ]),
            ]);
            await vscode.workspace.applyEdit(edit);
            await vscode.commands.executeCommand('notebook.cell.execute', {
                ranges: [{ start: index, end: index + 1 }],
                document: notebook.uri,
            });
            if (wait) {
                await until(() => notebook.cellAt(index).executionSummary?.success === true);
            }
        };
        const help = async (
            document: vscode.TextDocument,
            expected: string,
            activeParameter: number,
            endOffset = 0,
        ): Promise<void> => {
            const deadline = Date.now() + 10000;
            for (;;) {
                const result = await vscode.commands.executeCommand<
                    vscode.SignatureHelp | undefined
                >(
                    'vscode.executeSignatureHelpProvider',
                    document.uri,
                    document.positionAt(document.getText().length + endOffset),
                    ',',
                );
                if (result?.signatures[0]?.label === expected) {
                    assert.strictEqual(result.activeParameter, activeParameter);
                    return;
                }
                if (Date.now() > deadline) {
                    assert.fail(
                        `Missing ${expected} in ${document.uri.scheme}: ${JSON.stringify(result)}`,
                    );
                }
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
        };
        try {
            for (let i = 0; i < 2; i++) {
                await vscode.commands.executeCommand('r.interactive.open', manifests[i]);
                const notebook = vscode.workspace.notebookDocuments.find(
                    (doc) => doc.metadata.rSessionId === manifests[i].id,
                );
                assert.ok(notebook);
                notebooks.push(notebook);
                await execute(
                    notebook,
                    i === 0
                        ? 'interactive_signature <- function(x, y) x + y'
                        : 'interactive_signature <- function(alpha, beta, gamma = 3) alpha + beta + gamma',
                );
                const opened = await vscode.commands.executeCommand<{ inputUri: vscode.Uri }>(
                    'interactive.open',
                    { preserveFocus: true },
                    notebook.uri,
                );
                const input = await vscode.workspace.openTextDocument(opened.inputUri);
                inputs.push(input);
                previous.push(input.getText());
                await replace(input, 'interactive_signature(1, ');
            }
            await help(inputs[0], 'interactive_signature(x, y)', 1);
            await help(inputs[1], 'interactive_signature(alpha, beta, gamma = 3)', 1);
            await replace(inputs[1], 'interactive_signature(gamma = ');
            await help(inputs[1], 'interactive_signature(alpha, beta, gamma = 3)', 2);
            await execute(notebooks[0], 'Sys.sleep(1)', false);
            await until(() => manifests[0].status === 'busy');
            await help(inputs[0], 'interactive_signature(x, y)', 1);
            const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
                'vscode.executeHoverProvider',
                inputs[0].uri,
                new vscode.Position(0, 3),
            );
            assert.ok(
                hovers.some((hover) =>
                    hover.contents.some(
                        (content) =>
                            typeof content !== 'string' &&
                            content.value.includes('function (x, y)'),
                    ),
                ),
            );
            await until(() => manifests[0].status === 'idle');
            const source = await vscode.workspace.openTextDocument({
                language: 'r',
                content:
                    'interactive_signature <- function(local_arg) local_arg\ninteractive_signature()',
            });
            await help(source, 'interactive_signature(local_arg)', 0, -1);
        } finally {
            for (let i = 0; i < inputs.length; i++) {
                await replace(inputs[i], previous[i]);
            }
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        }
    });
    test('keeps source-file diagnostics working with lint caching enabled', async function () {
        this.timeout(timeoutWithLanguageServerWaits(2));
        // languageserver deliberately excludes files under the system temporary directory.
        const directory = fs.mkdtempSync(path.join(extensionRoot, '.r-interactive-source-'));
        try {
            const file = path.join(directory, 'diagnostics.R');
            fs.writeFileSync(file, 'file_value<-1\n');
            const document = await vscode.languages.setTextDocumentLanguage(
                await vscode.workspace.openTextDocument(file),
                'r',
            );
            await untilDiagnostics(document, (items) => items.length > 0, 'lint diagnostics');
            const diagnostics = vscode.languages.getDiagnostics(document.uri);
            assert.ok(
                !diagnostics.some((item) => item.message.includes('Failed to run diagnostics')),
                JSON.stringify(diagnostics),
            );
            assert.ok(diagnostics.some((item) => item.message.includes('spaces around')));
            const fix = new vscode.WorkspaceEdit();
            fix.replace(
                document.uri,
                new vscode.Range(0, 0, document.lineCount, 0),
                'file_value <- 1\n',
            );
            await vscode.workspace.applyEdit(fix);
            await untilDiagnostics(document, (items) => items.length === 0, 'diagnostics to clear');
            await document.save();
        } finally {
            sourceDirectories.push(directory);
        }
    });
    test('starts each Interactive input language server in its owning session directory', async () => {
        const service = languageService();
        try {
            for (const manifest of manifests) {
                await vscode.commands.executeCommand('r.interactive.open', manifest);
                const notebook = vscode.workspace.notebookDocuments.find(
                    (doc) => doc.metadata.rSessionId === manifest.id,
                );
                assert.ok(notebook);
                const result = await vscode.commands.executeCommand<{ inputUri: vscode.Uri }>(
                    'interactive.open',
                    { preserveFocus: true },
                    notebook.uri,
                );
                await until(() => {
                    const client = service.clients.get(result.inputUri.toString());
                    return (
                        client?.isRunning() === true &&
                        client.clientOptions.workspaceFolder?.uri.fsPath ===
                            vscode.Uri.file(manifest.directory).fsPath
                    );
                });
            }
        } finally {
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        }
    });
    test('reuses cell code in the input without executing it or replacing a draft', async () => {
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const input = vscode.workspace.textDocuments.find(
            (doc) => doc.uri.scheme === 'vscode-interactive-input' && doc.languageId === 'r',
        );
        assert.ok(input);
        const draft = new vscode.WorkspaceEdit();
        draft.insert(input.uri, new vscode.Position(0, 0), '# keep my draft');
        await vscode.workspace.applyEdit(draft);
        const client = new AgentClient(manifests[0]);
        await client.connect();
        try {
            const count = (await client.snapshot()).executions.length;
            const tabs = () =>
                vscode.window.tabGroups.all
                    .flatMap((group) => group.tabs.map((tab) => `${group.viewColumn}:${tab.label}`))
                    .sort();
            const before = tabs();
            await vscode.commands.executeCommand('r.interactive.reuseCell', notebook.cellAt(0));
            assert.deepStrictEqual(
                tabs(),
                before,
                'Cell reuse must keep the existing native Interactive tab',
            );
            assert.ok(input.getText().startsWith(`# keep my draft${documentEol(input)}`));
            assert.ok(input.getText().includes('editor_value <- 42'));
            assert.strictEqual((await client.snapshot()).executions.length, count);
        } finally {
            client.close();
            const reset = new vscode.WorkspaceEdit();
            reset.delete(input.uri, new vscode.Range(0, 0, input.lineCount, 0));
            await vscode.workspace.applyEdit(reset);
        }
    });
    test('late plot updates preserve the cell document, edited code, and execution summary', async function () {
        if (!manifests[0].capabilities.jgd) {
            this.skip();
        }
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const cell = notebook.cellAt(0);
        const plot = (): Record<string, unknown> | undefined =>
            cell.outputs
                .flatMap((output) => output.items)
                .filter((item) => item.mime === DISPLAY_MIME)
                .map(
                    (item) =>
                        JSON.parse(Buffer.from(item.data).toString()) as Record<string, unknown>,
                )
                .find((data) => data.kind === 'plot');
        await until(() => !!plot());
        const initial = plot();
        assert.ok(initial);
        const uri = cell.document.uri.toString(),
            summary = cell.executionSummary;
        const code = cell.document.getText() + documentEol(cell.document) + '# unsubmitted edit';
        const edit = new vscode.WorkspaceEdit();
        edit.replace(cell.document.uri, new vscode.Range(0, 0, cell.document.lineCount, 0), code);
        await vscode.workspace.applyEdit(edit);
        const client = new AgentClient(manifests[0]);
        await client.connect();
        try {
            await claimControl(client, { force: true });
            await client.request('resize', {
                device: initial.device,
                plot: initial.plot,
                width: 500,
                height: 350,
            });
            await until(() => plot()?.svg !== initial.svg);
            assert.strictEqual(notebook.cellAt(0).document.uri.toString(), uri);
            assert.strictEqual(notebook.cellAt(0).document.getText(), code);
            await until(() => cell.executionSummary?.success === true);
            assert.deepStrictEqual(cell.executionSummary, summary);
        } finally {
            await vscode.commands.executeCommand('r.interactive.takeControl', manifests[0]);
            client.close();
        }
    });
    test('queued cells wait for R to start before refreshing their output', async () => {
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            const index = notebook.cellCount;
            const edit = new vscode.WorkspaceEdit();
            edit.set(notebook.uri, [
                vscode.NotebookEdit.insertCells(index, [
                    new vscode.NotebookCellData(
                        vscode.NotebookCellKind.Code,
                        'Sys.sleep(0.8); cat("first-complete")',
                        'r',
                    ),
                    new vscode.NotebookCellData(
                        vscode.NotebookCellKind.Code,
                        'cat("queued-complete"); data.frame(x=1:3)',
                        'r',
                    ),
                ]),
            ]);
            await vscode.workspace.applyEdit(edit);
            await vscode.commands.executeCommand('notebook.cell.execute', {
                ranges: [{ start: index, end: index + 2 }],
                document: notebook.uri,
            });
            await until(() => notebook.cellAt(index + 1).executionSummary?.success === true);
            assert.ok(
                notebook
                    .cellAt(index + 1)
                    .outputs.some((output) =>
                        output.items.some((item) =>
                            Buffer.from(item.data).toString().includes('queued-complete'),
                        ),
                    ),
            );
            sinon.assert.notCalled(errors);
        } finally {
            errors.restore();
        }
    });
    test('cancelling queued cells completes their notebook execution without a start event', async () => {
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        const client = new AgentClient(manifests[0]);
        await client.connect();
        const gate = path.join(root, 'hold-running-cell');
        const executionState = async (cell: vscode.NotebookCell) => {
            const id = cell.metadata.rExecutionId as string | undefined;
            if (id) {
                return (await client.request<ExecutionRecord | null>('execution', { id }))?.state;
            }
        };
        try {
            fs.writeFileSync(gate, '');
            const index = notebook.cellCount;
            const edit = new vscode.WorkspaceEdit();
            edit.set(notebook.uri, [
                vscode.NotebookEdit.insertCells(index, [
                    new vscode.NotebookCellData(
                        vscode.NotebookCellKind.Code,
                        `while (file.exists(${rString(gate)})) Sys.sleep(0.05)`,
                        'r',
                    ),
                    new vscode.NotebookCellData(
                        vscode.NotebookCellKind.Code,
                        'stop("cancelled code must not run")',
                        'r',
                    ),
                ]),
            ]);
            await vscode.workspace.applyEdit(edit);
            await vscode.commands.executeCommand('notebook.cell.execute', {
                ranges: [{ start: index, end: index + 2 }],
                document: notebook.uri,
            });
            const cancelled = notebook.cellAt(index + 1);
            const running = notebook.cellAt(index);
            await until(
                async () =>
                    (await executionState(running)) === 'running' &&
                    (await executionState(cancelled)) === 'queued',
                'Timed out waiting for the first cell to run and the second cell to queue',
            );
            // Let the normal output-refresh timer run while the second cell is queued.
            await new Promise((resolve) => setTimeout(resolve, 150));
            await vscode.commands.executeCommand('r.interactive.cancelQueued', notebook.uri);
            assert.strictEqual(await executionState(cancelled), 'cancelled');
            fs.unlinkSync(gate);
            await until(() => running.executionSummary?.success === true);
            assert.strictEqual(cancelled.executionSummary?.success, undefined);
            assert.strictEqual(cancelled.outputs.length, 0);
            // A fresh handle is only allowed once the pending execution has ended.
            controller.createNotebookCellExecution(cancelled).end(undefined);
            sinon.assert.notCalled(errors);
        } finally {
            fs.rmSync(gate, { force: true });
            client.close();
            errors.restore();
        }
    });
    test('runs the diamonds data.table example through Send Selection without lifecycle errors', async function () {
        const packages = await promisify(execFile)('Rscript', [
            '-e',
            'cat(all(vapply(c("data.table", "ggplot2", "dplyr"), requireNamespace, logical(1), quietly=TRUE)))',
        ]);
        if (packages.stdout.trim() !== 'TRUE') {
            this.skip();
        }
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const code = String.raw`# R Script for Testing data.table with ggplot2 Diamonds Data
# ============================================================

library(data.table)
library(ggplot2)
library(dplyr)

# Load diamonds dataset as data.table
data(diamonds)
diamonds_dt <- as.data.table(diamonds)

cat("=== Data Overview ===\n")
cat("Dimensions:", nrow(diamonds_dt), "rows x", ncol(diamonds_dt), "columns\n")
cat("Column names:", colnames(diamonds_dt), "\n\n")

# Test 1: Basic Data Inspection
cat("=== Test 1: First few rows ===\n")
print(head(diamonds_dt, 3))
cat("\n")`;
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
            const index = notebook.cellCount;
            // Send a slow command first to exercise the queue through the source-editor path.
            await vscode.commands.executeCommand('r.runSelection', 'Sys.sleep(0.8)');
            await until(() => notebook.cellCount > index && manifests[0].status === 'busy');
            await vscode.commands.executeCommand('r.runSelection', code);
            await until(
                () =>
                    notebook.cellCount > index + 1 &&
                    notebook.cellAt(index + 1).executionSummary?.success === true,
            );
            const output = notebook
                .cellAt(index + 1)
                .outputs.flatMap((item) => item.items)
                .map((item) => Buffer.from(item.data).toString())
                .join('\n');
            assert.match(output, /53940 rows x 10 columns/);
            assert.match(output, /First few rows/);
            assert.match(output, /0\.23/);
            sinon.assert.notCalled(errors);
        } finally {
            errors.restore();
        }
    });
    test('Run Selection with no target offers live sessions and cancellation preserves the document and cursor', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'r',
            content: 'choice_cancelled <- 1\n2',
        });
        const editor = await vscode.window.showTextDocument(document);
        editor.selection = new vscode.Selection(0, 0, 0, 0);
        await vscode.commands.executeCommand('r.interactive.useTerminal');
        const terminals = sinon.stub(vscode.window, 'terminals').value([]);
        const active = sinon.stub(vscode.window, 'activeTerminal').value(undefined);
        const picker = sinon.stub(vscode.window, 'showQuickPick').resolves(undefined);
        const create = sinon.spy(vscode.window, 'createTerminal');
        try {
            await vscode.commands.executeCommand('r.runSelection');
            sinon.assert.calledOnce(picker);
            sinon.assert.notCalled(create);
            assert.strictEqual(picker.firstCall.args[1]?.title, 'Run R code');
            const choices = (await picker.firstCall.args[0]) as (vscode.QuickPickItem & {
                manifest?: SessionManifest;
                create?: boolean;
                terminal?: boolean;
            })[];
            assert.ok(choices.some((item) => item.create));
            assert.ok(choices.some((item) => item.terminal));
            for (const manifest of manifests) {
                assert.ok(choices.some((item) => item.manifest?.id === manifest.id));
            }
            assert.strictEqual(document.getText(), 'choice_cancelled <- 1\n2');
            assert.strictEqual(editor.selection.active.line, 0);
            assert.strictEqual(editor.selection.active.character, 0);
        } finally {
            terminals.restore();
            active.restore();
            picker.restore();
            create.restore();
        }
    });

    test('Run Selection connects the chosen existing session and submits the captured code once', async () => {
        await vscode.commands.executeCommand('r.interactive.useTerminal');
        const terminals = sinon.stub(vscode.window, 'terminals').value([]);
        const picker = sinon.stub(vscode.window, 'showQuickPick').resolves({
            label: manifests[1].label,
            manifest: manifests[1],
        } as vscode.QuickPickItem);
        try {
            await vscode.commands.executeCommand('r.runSelection', 'chosen_target_value <- 42');
            await vscode.commands.executeCommand('r.runSelection', 'chosen_target_value + 1');
            sinon.assert.calledOnce(picker);
            const client = new AgentClient(manifests[1]);
            await client.connect();
            try {
                const snapshot = await client.snapshot();
                assert.strictEqual(
                    snapshot.executions.filter(
                        (record) => record.code === 'chosen_target_value <- 42',
                    ).length,
                    1,
                );
                assert.ok(
                    snapshot.executions.some((record) => record.code === 'chosen_target_value + 1'),
                );
            } finally {
                client.close();
            }
        } finally {
            terminals.restore();
            picker.restore();
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        }
    });

    test('concurrent submissions share the target chooser and create only one R terminal', async () => {
        await vscode.commands.executeCommand('r.interactive.useTerminal');
        const terminals = sinon.stub(vscode.window, 'terminals').value([]);
        const active = sinon.stub(vscode.window, 'activeTerminal').value(undefined);
        const picker = sinon.stub(vscode.window, 'showQuickPick').callsFake(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { label: 'Create R terminal', terminal: true } as vscode.QuickPickItem;
        });
        const sendText = sinon.spy();
        const terminal = {
            name: 'R Interactive',
            processId: Promise.resolve(undefined),
            show: () => undefined,
            sendText,
            dispose: () => undefined,
        } as unknown as vscode.Terminal;
        const create = sinon.stub(vscode.window, 'createTerminal').returns(terminal);
        const configuration = vscode.workspace.getConfiguration('r');
        const watcher = configuration.inspect<boolean>('sessionWatcher')?.globalValue;
        await configuration.update('sessionWatcher', false, vscode.ConfigurationTarget.Global);
        try {
            await Promise.all([
                vscode.commands.executeCommand(
                    'r.runSelection',
                    'terminal_choice_one <- 1\nterminal_choice_one + 1',
                ),
                vscode.commands.executeCommand(
                    'r.runSelection',
                    'terminal_choice_two <- 2\nterminal_choice_two + 1',
                ),
            ]);
            sinon.assert.calledOnce(picker);
            sinon.assert.calledOnce(create);
            assert.deepStrictEqual(
                sendText.args.map((args) => args[0] as string),
                [
                    'terminal_choice_one <- 1',
                    'terminal_choice_one + 1',
                    'terminal_choice_two <- 2',
                    'terminal_choice_two + 1',
                ],
            );
        } finally {
            terminals.restore();
            active.restore();
            picker.restore();
            create.restore();
            await configuration.update(
                'sessionWatcher',
                watcher,
                vscode.ConfigurationTarget.Global,
            );
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        }
    });

    test('Run Selection can create a persistent Interactive session and ordinary R exit leaves a restored notice', async () => {
        const settings = vscode.workspace.getConfiguration('r');
        const previousNode = settings.inspect<string>('interactive.nodePath')?.globalValue;
        await vscode.commands.executeCommand('r.interactive.useTerminal');
        const terminals = sinon.stub(vscode.window, 'terminals').value([]);
        const picker = sinon
            .stub(vscode.window, 'showQuickPick')
            .callsFake(
                (_items, options) =>
                    Promise.resolve(
                        options?.title === 'Run R code'
                            ? { label: 'New R Interactive window', create: true }
                            : { label: 'arf', value: 'arf' },
                    ) as ReturnType<typeof vscode.window.showQuickPick>,
            );
        const input = sinon
            .stub(vscode.window, 'showInputBox')
            .resolves('Created by Run Selection');
        let client: AgentClient | undefined;
        let notebook: vscode.NotebookDocument | undefined;
        try {
            // Exercise successful agent creation with the default VS Code runtime.
            await settings.update('interactive.nodePath', '', vscode.ConfigurationTarget.Global);
            await vscode.commands.executeCommand('r.runSelection', 'created_target_value <- 123');
            notebook = vscode.workspace.notebookDocuments.find(
                (doc) =>
                    doc.metadata.rSessionId &&
                    !manifests.some((item) => item.id === doc.metadata.rSessionId),
            );
            assert.ok(notebook);
            const manifest = JSON.parse(
                fs.readFileSync(
                    path.join(root, String(notebook.metadata.rSessionId), 'manifest.json'),
                    'utf8',
                ),
            ) as SessionManifest;
            const config = JSON.parse(
                fs.readFileSync(path.join(root, manifest.id, 'config.json'), 'utf8'),
            ) as AgentConfig;
            assert.strictEqual(config.maxOutputBytes, 4 * 1024 * 1024);
            assert.strictEqual(config.maxJournalBytes, 128 * 1024 * 1024);
            assert.strictEqual(config.maxAssetBytes, 1024 * 1024 * 1024);
            client = new AgentClient(manifest);
            await client.connect();
            const snapshot = await client.snapshot();
            assert.strictEqual(
                snapshot.executions.filter(
                    (record) => record.code === 'created_target_value <- 123',
                ).length,
                1,
            );
            await until(
                () =>
                    notebook?.getCells().some((cell) => cell.executionSummary?.success === true) ??
                    false,
            );
            await vscode.commands.executeCommand('r.runSelection', 'q("no")');
            await until(
                () =>
                    notebook?.getCells().some((cell) => cell.metadata.rNoticeKind === 'stopped') ??
                    false,
            );
            const uri = notebook.uri;
            await vscode.commands.executeCommand('r.interactive.detach', uri);
            await vscode.commands.executeCommand('r.interactive.open', manifest);
            assert.strictEqual(
                notebook.getCells().filter((cell) => cell.metadata.rNoticeKind === 'stopped')
                    .length,
                1,
            );
            assert.ok(
                notebook
                    .getCells()
                    .some((cell) => cell.document.getText().includes('R session stopped')),
            );
            assert.ok(
                notebook
                    .getCells()
                    .some((cell) =>
                        cell.document.getText().includes('The transcript is retained.'),
                    ),
                'Notice body must keep breakable spaces so it wraps in narrow windows',
            );
        } finally {
            terminals.restore();
            picker.restore();
            input.restore();
            await settings.update(
                'interactive.nodePath',
                previousNode,
                vscode.ConfigurationTarget.Global,
            );
            if (notebook) {
                await vscode.commands.executeCommand('r.interactive.detach', notebook.uri);
            }
            if (client) {
                await claimControl(client, { force: true });
                await client.request('stop');
                for (
                    let i = 0;
                    i < 100 &&
                    (await client.request<{ status: string }>('heartbeat')).status !== 'exited';
                    i++
                ) {
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
                await client.request('shutdown');
                client.close();
            }
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        }
    });

    async function focusInteractiveInput(notebook: vscode.NotebookDocument): Promise<void> {
        const { inputUri } = await vscode.commands.executeCommand<{ inputUri: vscode.Uri }>(
            'interactive.open',
            { preserveFocus: false },
            notebook.uri,
        );
        await vscode.commands.executeCommand('interactive.input.focus');
        await until(
            () => vscode.window.activeTextEditor?.document.uri.toString() === inputUri.toString(),
            `Expected focus on the Interactive input for ${notebook.uri.toString()}`,
        );
    }

    test('New Persistent Interactive Session focuses its own input and preserves the previous session draft', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const settings = vscode.workspace.getConfiguration('r');
        const previousArf = settings.inspect<string>('interactive.arfPath')?.globalValue;
        const previousNode = settings.inspect<string>('interactive.nodePath')?.globalValue;
        const override = nodeOverride('custom Node for creation');
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const original = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(original);
        await focusInteractiveInput(original);
        const originalInput = vscode.window.activeTextEditor?.document;
        assert.strictEqual(originalInput?.uri.scheme, 'vscode-interactive-input');
        assert.ok(originalInput);
        const originalText = originalInput.getText();
        const draft = new vscode.WorkspaceEdit();
        draft.replace(
            originalInput.uri,
            new vscode.Range(0, 0, originalInput.lineCount, 0),
            '# unfinished work in the previous session',
        );
        await vscode.workspace.applyEdit(draft);
        const before = new Set(vscode.workspace.notebookDocuments.map((doc) => doc.uri.toString()));
        const inputsBefore = new Set(
            vscode.workspace.textDocuments.map((doc) => doc.uri.toString()),
        );
        const picker = sinon
            .stub(vscode.window, 'showQuickPick')
            .resolves({ label: 'arf', value: 'arf' } as vscode.QuickPickItem);
        const name = sinon.stub(vscode.window, 'showInputBox').resolves('New session focus');
        const execute = vscode.commands.executeCommand.bind(vscode.commands);
        const commands = sinon.stub(vscode.commands, 'executeCommand').callThrough();
        commands
            .withArgs('interactive.open')
            .callsFake(async (command: string, ...args: unknown[]) => {
                const result = await execute<{ notebookUri: vscode.Uri; inputUri: vscode.Uri }>(
                    command,
                    ...args,
                );
                if (args[3] === 'arf: New session focus') {
                    // Emulate native models retained under a recycled numbered URI.
                    const retained = new vscode.WorkspaceEdit();
                    retained.set(result.notebookUri, [
                        vscode.NotebookEdit.insertCells(0, [
                            new vscode.NotebookCellData(
                                vscode.NotebookCellKind.Code,
                                '# previous window draft',
                                'r',
                            ),
                        ]),
                    ]);
                    retained.insert(
                        result.inputUri,
                        new vscode.Position(0, 0),
                        '# previous window input',
                    );
                    await vscode.workspace.applyEdit(retained);
                }
                return result;
            });
        let notebook: vscode.NotebookDocument | undefined;
        let client: AgentClient | undefined;
        try {
            await settings.update(
                'interactive.arfPath',
                process.env.ARF_PATH ?? 'arf',
                vscode.ConfigurationTarget.Global,
            );
            await settings.update(
                'interactive.nodePath',
                `"\${userHome}/${path.relative(os.homedir(), override.executable)}"`,
                vscode.ConfigurationTarget.Global,
            );
            await vscode.commands.executeCommand('r.interactive.new');
            notebook = vscode.workspace.notebookDocuments.find(
                (doc) => !before.has(doc.uri.toString()) && doc.metadata.rSessionId,
            );
            assert.ok(notebook);
            const manifest = JSON.parse(
                fs.readFileSync(
                    path.join(root, String(notebook.metadata.rSessionId), 'manifest.json'),
                    'utf8',
                ),
            ) as SessionManifest;
            // Acquire cleanup handles before assertions so a failure cannot leave
            // an extra session or notebook to affect subsequent tests.
            client = new AgentClient(manifest);
            await client.connect();
            assertNodeLaunched(override.log);
            assert.strictEqual(
                vscode.window.tabGroups.all
                    .flatMap((group) => group.tabs)
                    .filter((tab) => tab.label === 'arf: New session focus').length,
                1,
                'Focusing the new native input must not open a duplicate tab in the previous editor group',
            );
            const input = vscode.workspace.textDocuments.find(
                (doc) =>
                    doc.uri.scheme === 'vscode-interactive-input' &&
                    !inputsBefore.has(doc.uri.toString()),
            );
            assert.ok(input);
            await until(
                () =>
                    vscode.window.activeTextEditor?.document.uri.toString() ===
                    input.uri.toString(),
            );
            assert.notStrictEqual(input.uri.toString(), originalInput.uri.toString());
            assert.strictEqual(
                originalInput.getText(),
                '# unfinished work in the previous session',
            );
            assert.strictEqual(
                input.getText(),
                '',
                'A new session must not inherit a recycled input model',
            );
            assert.strictEqual(
                notebook.cellCount,
                0,
                'A new session must not inherit old notebook drafts',
            );
            const code = 'new_session_focus_value <- 123';
            const edit = new vscode.WorkspaceEdit();
            edit.insert(input.uri, new vscode.Position(0, 0), code);
            await vscode.workspace.applyEdit(edit);
            await vscode.commands.executeCommand('interactive.execute', notebook.uri);
            await until(
                () =>
                    notebook
                        ?.getCells()
                        .some(
                            (cell) =>
                                cell.document.getText() === code &&
                                cell.executionSummary?.success === true,
                        ) ?? false,
            );
            assert.ok(!original.getCells().some((cell) => cell.document.getText() === code));
        } finally {
            commands.restore();
            picker.restore();
            name.restore();
            await settings.update(
                'interactive.arfPath',
                previousArf,
                vscode.ConfigurationTarget.Global,
            );
            await settings.update(
                'interactive.nodePath',
                previousNode,
                vscode.ConfigurationTarget.Global,
            );
            if (notebook) {
                await vscode.commands.executeCommand('r.interactive.detach', notebook.uri);
            }
            if (client) {
                await claimControl(client, { force: true });
                await client.request('stop');
                for (
                    let i = 0;
                    i < 100 &&
                    (await client.request<{ status: string }>('heartbeat')).status !== 'exited';
                    i++
                ) {
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
                await client.request('shutdown');
                client.close();
            }
            const restore = new vscode.WorkspaceEdit();
            restore.replace(
                originalInput.uri,
                new vscode.Range(0, 0, originalInput.lineCount, 0),
                originalText,
            );
            await vscode.workspace.applyEdit(restore);
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        }
    });

    test('history export chooses one format before saving and supports cancelling either step', async () => {
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const picker = sinon.stub(vscode.window, 'showQuickPick').resolves(undefined);
        const save = sinon.stub(vscode.window, 'showSaveDialog').resolves(undefined);
        try {
            await vscode.commands.executeCommand('r.interactive.export', notebook.uri);
            sinon.assert.notCalled(save);
            const choices = picker.firstCall.args[0] as (vscode.QuickPickItem & {
                format: string;
            })[];
            assert.deepStrictEqual(
                choices.map((choice) => choice.format),
                ['rnb', 'ipynb', 'R', 'html'],
            );
            for (const choice of choices) {
                picker.resolves(choice);
                await vscode.commands.executeCommand('r.interactive.export', notebook.uri);
                const options = save.lastCall.args[0];
                assert.deepStrictEqual(options?.filters, { [choice.label]: [choice.format] });
                assert.strictEqual(
                    options?.defaultUri?.fsPath,
                    vscode.Uri.file(
                        path.join(root, `${manifests[0].label}-history.${choice.format}`),
                    ).fsPath,
                );
            }
            assert.strictEqual(save.callCount, 4);
        } finally {
            picker.restore();
            save.restore();
        }
    });

    function lastSavedOutputItems(file: string): { mime: string; data: Buffer }[] {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as {
            cells: { outputs?: { items: { mime: string; data: string }[] }[] }[];
        };
        return (saved.cells.at(-1)?.outputs ?? []).flatMap((output) =>
            output.items.map((item) => ({
                mime: item.mime,
                data: Buffer.from(item.data, 'base64'),
            })),
        );
    }

    test('exports R-formatted numeric labels to HTML and retains raw numbers in saved notebooks', async () => {
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        // Run Selection follows the focused document's binding, which can still
        // belong to another session after r.interactive.open preserves focus.
        await focusInteractiveInput(notebook);
        const index = notebook.cellCount;
        const submitted = await vscode.commands.executeCommand(
            'r.runSelection',
            'options(digits=7, scipen=0); data.frame(price_per_carat=c(326/0.23, 326/0.21, 1400))',
        );
        assert.strictEqual(submitted, true);
        await until(
            () =>
                notebook.cellCount > index &&
                notebook.cellAt(index).executionSummary?.success === true,
        );
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        const saved = sinon.stub(vscode.window, 'showSaveDialog');
        const format = sinon
            .stub(vscode.window, 'showQuickPick')
            .resolves({ label: 'HTML report', format: 'html' } as vscode.QuickPickItem);
        try {
            const htmlFile = path.join(root, 'numeric.html');
            saved.resolves(vscode.Uri.file(htmlFile));
            await vscode.commands.executeCommand('r.interactive.export', notebook.uri);
            const html = fs.readFileSync(htmlFile, 'utf8');
            const notebookFile = path.join(root, 'numeric.rnb');
            saved.resolves(vscode.Uri.file(notebookFile));
            format.resolves({
                label: 'R Interactive notebook',
                format: 'rnb',
            } as vscode.QuickPickItem);
            await vscode.commands.executeCommand('r.interactive.export', notebook.uri);
            const items = lastSavedOutputItems(notebookFile);
            const table = items
                .filter((item) => item.mime === DISPLAY_MIME)
                .map(
                    (item) =>
                        JSON.parse(Buffer.from(item.data).toString()) as Record<string, unknown>,
                )
                .find((data) => data.kind === 'table');
            assert.ok(table);
            const labels = (table.formattedColumns as Record<string, string[]>)['1'];
            assert.strictEqual(labels.length, 3);
            for (const label of labels) {
                assert.ok(html.includes(`<td style="text-align:right">${label}</td>`));
            }
            assert.ok(
                Math.abs((table.rows as Record<string, number>[])[0]['1'] - 326 / 0.23) < 1e-10,
            );
            assert.strictEqual(table.connected, false);
            assert.match(String(table.printedText), /price_per_carat/);
            const plain = items.find((item) => item.mime === 'text/plain');
            assert.ok(plain);
            assert.strictEqual(Buffer.from(plain.data).toString(), table.printedText);
            const context = bundleContext();
            const manager = interactiveManager(context) as unknown as {
                rendererMessage(
                    editor: vscode.NotebookEditor,
                    message: Record<string, unknown>,
                ): Promise<void>;
            };
            const editor = vscode.window.visibleNotebookEditors.find(
                (editor) => editor.notebook === notebook,
            );
            assert.ok(editor);
            const before = notebook.cellCount;
            await manager.rendererMessage(editor, {
                displayId: table.displayId,
                generation: table.generation,
                action: 'tableView',
                mode: 'text',
            });
            assert.strictEqual(
                notebook.cellCount,
                before,
                'Selecting a view must not execute another cell',
            );
            saved.resolves(vscode.Uri.file(htmlFile));
            format.resolves({ label: 'HTML report', format: 'html' } as vscode.QuickPickItem);
            await vscode.commands.executeCommand('r.interactive.export', notebook.uri);
            assert.ok(
                fs
                    .readFileSync(htmlFile, 'utf8')
                    .includes(`<pre>${String(table.printedText)}</pre>`),
            );
            saved.resolves(vscode.Uri.file(notebookFile));
            format.resolves({
                label: 'R Interactive notebook',
                format: 'rnb',
            } as vscode.QuickPickItem);
            await vscode.commands.executeCommand('r.interactive.export', notebook.uri);
            const custom = lastSavedOutputItems(notebookFile).find(
                (item) => item.mime === DISPLAY_MIME,
            );
            assert.ok(custom);
            assert.strictEqual(
                (JSON.parse(Buffer.from(custom.data).toString()) as Record<string, unknown>)
                    .tableView,
                'text',
            );
            sinon.assert.notCalled(errors);
        } finally {
            errors.restore();
            saved.restore();
            format.restore();
        }
    });
    test('unclassed list cells route browsing to their owner and save text preferences', async () => {
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const index = notebook.cellCount;
        await vscode.commands.executeCommand(
            'r.runSelection',
            'list(nested=list(value=1:2, table=data.frame(value=1:2)), label="root")',
        );
        await until(
            () =>
                notebook.cellCount > index &&
                notebook.cellAt(index).executionSummary?.success === true,
        );
        const custom = notebook
            .cellAt(index)
            .outputs.flatMap((output) => output.items)
            .find((item) => item.mime === DISPLAY_MIME);
        assert.ok(custom);
        const list = JSON.parse(Buffer.from(custom.data).toString()) as Record<string, unknown>;
        assert.strictEqual(list.kind, 'list');
        assert.strictEqual((list.children as unknown[]).length, 2);
        const plain = notebook
            .cellAt(index)
            .outputs.flatMap((output) => output.items)
            .find((item) => item.mime === 'text/plain');
        assert.ok(plain);
        assert.strictEqual(Buffer.from(plain.data).toString(), list.printedText);
        const context = bundleContext();
        const manager = interactiveManager(context) as unknown as {
            messages: vscode.NotebookRendererMessaging;
            rendererMessage(
                editor: vscode.NotebookEditor,
                message: Record<string, unknown>,
            ): Promise<void>;
        };
        const editor = vscode.window.visibleNotebookEditors.find(
            (editor) => editor.notebook === notebook,
        );
        assert.ok(editor);
        const replies = sinon.spy(manager.messages, 'postMessage');
        const panels = sinon.spy(vscode.window, 'createWebviewPanel');
        const saved = sinon
            .stub(vscode.window, 'showSaveDialog')
            .resolves(vscode.Uri.file(path.join(root, 'list.rnb')));
        const format = sinon
            .stub(vscode.window, 'showQuickPick')
            .resolves({ label: 'Notebook', format: 'rnb' } as vscode.QuickPickItem);
        const message = {
            displayId: list.displayId,
            generation: list.generation,
            outputId: 'list-test',
        };
        try {
            await vscode.commands.executeCommand('r.interactive.open', manifests[1]);
            await manager.rendererMessage(editor, {
                ...message,
                action: 'listPage',
                path: [1],
                start: 1,
                requestId: 1,
            });
            const page = replies.lastCall.args[0] as { result: { children: { label: string }[] } };
            assert.strictEqual(page.result.children[0].label, 'value');
            await manager.rendererMessage(editor, {
                ...message,
                action: 'listItem',
                path: [1],
                index: 2,
                requestId: 2,
            });
            await until(() => panels.calledOnce);
            assert.match(panels.firstCall.args[1], /Cell \d+: List\$nested\$table/);
            await manager.rendererMessage(editor, { ...message, action: 'list', path: [] });
            await until(() => panels.callCount === 2);
            assert.strictEqual(notebook.cellCount, index + 1, 'Browsing must not run another cell');
            await manager.rendererMessage(editor, { ...message, action: 'listView', mode: 'text' });
            await vscode.commands.executeCommand('r.interactive.export', notebook.uri);
            const item = lastSavedOutputItems(path.join(root, 'list.rnb')).find(
                (item) => item.mime === DISPLAY_MIME,
            );
            assert.ok(item);
            const exported = JSON.parse(Buffer.from(item.data).toString()) as Record<
                string,
                unknown
            >;
            assert.strictEqual(exported.listView, 'text');
            assert.strictEqual(exported.connected, false);
            assert.strictEqual(exported.printedText, list.printedText);
        } finally {
            replies.restore();
            panels.returnValues.forEach((panel) => {
                panel.dispose();
            });
            panels.restore();
            saved.restore();
            format.restore();
        }
    });

    test('large native cells export their snapshot scope and open the full data viewer', async () => {
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const index = notebook.cellCount;
        await vscode.commands.executeCommand(
            'r.runSelection',
            'data.frame(id=seq_len(832976871L))',
        );
        await until(
            () =>
                notebook.cellCount > index &&
                notebook.cellAt(index).executionSummary?.success === true,
        );
        const custom = notebook
            .cellAt(index)
            .outputs.flatMap((output) => output.items)
            .find((item) => item.mime === DISPLAY_MIME);
        assert.ok(custom);
        const table = JSON.parse(Buffer.from(custom.data).toString()) as Record<string, unknown>;
        assert.strictEqual(table.totalRows, 832976871);
        assert.strictEqual(table.sourceRows, 832976871);
        // The saved preview keeps raw cell values; the live grid returns display strings.
        assert.strictEqual((table.rows as Record<string, unknown>[])[0]['1'], 1);
        assert.ok(typeof table.handleId === 'string');
        const file = path.join(root, 'large-preview.html');
        const saved = sinon.stub(vscode.window, 'showSaveDialog').resolves(vscode.Uri.file(file));
        const format = sinon
            .stub(vscode.window, 'showQuickPick')
            .resolves({ label: 'HTML report', format: 'html' } as vscode.QuickPickItem);
        const panels = sinon.spy(vscode.window, 'createWebviewPanel');
        try {
            await vscode.commands.executeCommand('r.interactive.export', notebook.uri);
            const savedHtml = fs.readFileSync(file, 'utf8');
            assert.ok(savedHtml.includes('Saved preview: first 20 of 832,976,871 rows'));
            const manager = interactiveManager() as unknown as {
                messages: vscode.NotebookRendererMessaging;
                rendererMessage(
                    editor: vscode.NotebookEditor,
                    message: Record<string, unknown>,
                ): Promise<void>;
            };
            const editor = vscode.window.visibleNotebookEditors.find(
                (editor) => editor.notebook === notebook,
            );
            assert.ok(editor);
            const replies = sinon.spy(manager.messages, 'postMessage');
            try {
                await manager.rendererMessage(editor, {
                    displayId: table.displayId,
                    generation: table.generation,
                    action: 'page',
                    start: 832976860,
                    size: 20,
                    live: true,
                    refresh: true,
                    requestId: 77,
                });
                const response = replies.lastCall.args[0] as {
                    requestId: number;
                    result: { startRow: number; live: boolean; rows: Record<string, string>[] };
                    error?: string;
                };
                assert.strictEqual(response.error, undefined);
                assert.strictEqual(response.requestId, 77);
                assert.strictEqual(response.result.live, true);
                assert.strictEqual(response.result.rows[10]['1'], '832976871');
                assert.strictEqual(
                    notebook
                        .cellAt(index)
                        .outputs.flatMap((output) => output.items)
                        .find((item) => item.mime === DISPLAY_MIME),
                    custom,
                    'Browsing must not replace the saved output',
                );
                await vscode.commands.executeCommand('r.interactive.export', notebook.uri);
                assert.strictEqual(fs.readFileSync(file, 'utf8'), savedHtml);
            } finally {
                replies.restore();
            }
            await manager.rendererMessage(editor, {
                displayId: table.displayId,
                generation: table.generation,
                action: 'table',
            });
            sinon.assert.calledOnce(panels);
            assert.match(panels.firstCall.args[1], /Cell \d+: table$/);
            assert.strictEqual(
                notebook.cellCount,
                index + 1,
                'Opening the full viewer must not execute another cell',
            );
        } finally {
            for (const panel of panels.returnValues) {
                panel.dispose();
            }
            saved.restore();
            format.restore();
            panels.restore();
        }
    });

    test('coalesces timing storage writes without blocking completed cells', async () => {
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const context = bundleContext();
        const manager = interactiveManager(context) as unknown as {
            timingWrites?: { flush(): Promise<void> };
        };
        await manager.timingWrites?.flush();
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        type Timings = [string, { startTime: number; endTime: number }][];
        const snapshots: Timings[] = [],
            keys: string[] = [];
        let release!: () => void;
        const delayed = new Promise<void>((resolve) => {
            release = resolve;
        });
        const original = context.workspaceState.update.bind(context.workspaceState);
        const storage = sinon
            .stub(context.workspaceState, 'update')
            .callsFake(async (key, value) => {
                if (key === 'r.interactive.executionTimings') {
                    snapshots.push(value as Timings);
                    if (snapshots.length === 1) {
                        await delayed;
                    }
                }
                await original(key, value);
            });
        try {
            for (let index = 0; index < 3; index++) {
                const position = notebook.cellCount;
                await vscode.commands.executeCommand(
                    'r.runSelection',
                    `timing_storage_cell <- ${index}`,
                );
                await until(
                    () =>
                        notebook.cellCount > position &&
                        notebook.cellAt(position).executionSummary?.success === true,
                );
                const cell = notebook.cellAt(position);
                keys.push(
                    `${manifests[0].id}:${manifests[0].generation}:${String(cell.metadata.rExecutionId)}`,
                );
            }
            assert.strictEqual(
                snapshots.length,
                1,
                'Timing writes must not overlap while cells continue completing',
            );
        } finally {
            release();
            await manager.timingWrites?.flush();
            await Promise.all(storage.returnValues);
            storage.restore();
        }
        assert.strictEqual(
            snapshots.length,
            2,
            'The next write must coalesce intervening completions',
        );
        const saved = new Map(
            context.workspaceState.get<Timings>('r.interactive.executionTimings', []),
        );
        for (const key of keys) {
            assert.ok(saved.has(key), `Missing completed execution ${key}`);
        }
    });

    test('reports final output failures while preserving R success and allowing the next cell', async () => {
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const manager = interactiveManager() as unknown as {
            views: Map<
                string,
                {
                    client: AgentClient;
                    model: Transcript;
                    executions: Map<string, unknown>;
                    outputQueue: { flush(): Promise<void> };
                }
            >;
            renderOutputs(view: unknown, id: string): Promise<void>;
        };
        const view = [...manager.views.values()].find(
            (view) => view.client.manifest.id === manifests[0].id,
        );
        assert.ok(view);
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const original = manager.renderOutputs.bind(manager);
        const failure = new Error('Final notebook output could not be delivered');
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        let failedId: string | undefined;
        const render = sinon.stub(manager, 'renderOutputs').callsFake((current, id) => {
            const record = view.model.cells.get(id)?.record;
            if (
                current === view &&
                record?.code.startsWith('final_output_failure_runs <-') &&
                record.state === 'success'
            ) {
                failedId = id;
                return Promise.reject(failure);
            }
            return original(current, id);
        });
        try {
            const position = notebook.cellCount;
            await vscode.commands.executeCommand(
                'r.runSelection',
                'final_output_failure_runs <- get0("final_output_failure_runs", ifnotfound=0L) + 1L; cat("before failure\\n"); Sys.sleep(0.4); cat("final output\\n")',
            );
            await until(
                () =>
                    notebook.cellCount > position &&
                    notebook.cellAt(position).executionSummary?.success === true &&
                    errors.called,
            );
            await view.outputQueue.flush();
            const cell = notebook.cellAt(position),
                id = String(cell.metadata.rExecutionId);
            assert.strictEqual(failedId, id, 'Exercise the final output update');
            assert.strictEqual(
                view.model.cells.get(id)?.record.state,
                'success',
                'The evaluation result must remain R success',
            );
            assert.ok(
                !view.executions.has(id),
                'A failed output update must release the execution handle',
            );
            assert.ok(
                cell.executionSummary?.timing,
                'Failed delivery must still finish the elapsed timer',
            );
            assert.ok(
                errors.getCalls().some((call) => String(call.args[0]).includes(failure.message)),
                'Delivery failures must be reported',
            );
            const next = notebook.cellCount;
            await vscode.commands.executeCommand(
                'r.runSelection',
                'cat("runs=", final_output_failure_runs, sep="")',
            );
            await until(
                () =>
                    notebook.cellCount > next &&
                    notebook.cellAt(next).executionSummary?.success === true,
            );
            const text = notebook
                .cellAt(next)
                .outputs.flatMap((output) => output.items)
                .filter((item) => item.mime === 'application/vnd.code.notebook.stdout')
                .map((item) => Buffer.from(item.data).toString())
                .join('');
            assert.strictEqual(text, 'runs=1', 'Recovery must not rerun successful R code');
        } finally {
            await view.outputQueue.flush();
            render.restore();
            errors.restore();
        }
    });

    test('continues processing runtime events while a plot update is delayed', async function () {
        if (!manifests[0].capabilities.jgd) {
            this.skip();
        }
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const manager = interactiveManager(bundleContext()) as unknown as {
            views: Map<
                string,
                {
                    client: AgentClient;
                    model: Transcript;
                    chain: Promise<void>;
                    outputQueue: { flush(): Promise<void> };
                }
            >;
            outputs(view: unknown, cell: TranscriptCell): Promise<vscode.NotebookCellOutput[]>;
        };
        const view = [...manager.views.values()].find(
            (view) => view.client.manifest.id === manifests[0].id,
        );
        assert.ok(view);
        let release!: () => void;
        const delayed = new Promise<void>((resolve) => {
            release = resolve;
        });
        let executionId: string | undefined, completed: SessionEvent | undefined;
        const original = manager.outputs.bind(manager);
        const output = sinon.stub(manager, 'outputs').callsFake(async (current, cell) => {
            if (
                current === view &&
                cell.record.code.includes('delayed_plot_update') &&
                cell.outputs.some((item) => item.data.kind === 'plot') &&
                !executionId
            ) {
                executionId = cell.record.id;
                await delayed;
            }
            return original(current, cell);
        });
        const listener = (event: SessionEvent): void => {
            if (event.executionId === executionId && event.type === 'finished') {
                completed = event;
            }
        };
        view.client.on('event', listener);
        let observed: string | undefined,
            released = 0;
        try {
            await vscode.commands.executeCommand(
                'r.runSelection',
                'delayed_plot_update <- TRUE; plot(1:3); Sys.sleep(0.7); title("final delayed plot"); cat("tail after plot\\n")',
            );
            await until(
                () => !!completed,
                'The R execution must finish while the output update is still pending',
            );
            await new Promise((resolve) => setTimeout(resolve, 350));
            observed = view.model.cells.get(executionId!)?.record.state;
        } finally {
            released = Date.now();
            release();
            view.client.off('event', listener);
            await view.chain;
            await view.outputQueue.flush();
            output.restore();
        }
        assert.strictEqual(
            observed,
            'success',
            'Output delivery must not block processing the runtime completion event',
        );
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const cell = notebook.getCells().find((cell) => cell.metadata.rExecutionId === executionId);
        assert.ok(cell);
        await until(() => cell.executionSummary?.success === true);
        const timing = cell.executionSummary?.timing;
        assert.ok(timing);
        assert.ok(
            timing.endTime >= released,
            'The completed timer must include the delayed output delivery',
        );
        assert.ok(
            completed && timing.endTime - completed.time >= 300,
            'Completion must not backdate the live timer to R finishing',
        );
        const finalSvg = cell.outputs
            .flatMap((output) => output.items)
            .find((item) => item.mime === 'image/svg+xml');
        assert.ok(finalSvg);
        assert.match(Buffer.from(finalSvg.data).toString(), /final delayed plot/);
        const text = cell.outputs
            .flatMap((output) => output.items)
            .filter((item) => item.mime === 'application/vnd.code.notebook.stdout')
            .map((item) => Buffer.from(item.data).toString())
            .join('');
        assert.strictEqual(
            text,
            'tail after plot\n',
            'Events arriving during the delayed update must retain their console output',
        );
        const key = `${manifests[0].id}:${view.model.generation}:${executionId!}`;
        const saved = new Map(
            bundleContext().workspaceState.get<[string, typeof timing][]>(
                'r.interactive.executionTimings',
                [],
            ),
        );
        assert.deepStrictEqual(
            saved.get(key),
            timing,
            'Total timing must be saved for reconnect and restore',
        );
        await vscode.commands.executeCommand('r.interactive.detach', notebook.uri);
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const restored = vscode.workspace.notebookDocuments
            .find((doc) => doc.metadata.rSessionId === manifests[0].id)
            ?.getCells()
            .find((cell) => cell.metadata.rExecutionId === executionId);
        assert.deepStrictEqual(
            restored?.executionSummary?.timing,
            timing,
            'Reconnecting must preserve the displayed duration',
        );
    });

    test('streams an eight-panel plot in place without rereading unchanged assets', async function () {
        if (!manifests[0].capabilities.jgd) {
            this.skip();
        }
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const manager = interactiveManager(bundleContext()) as unknown as {
            views: Map<string, { client: AgentClient }>;
        };
        const view = [...manager.views.values()].find(
            (view) => view.client.manifest.id === manifests[0].id,
        );
        assert.ok(view);
        const requests = sinon.spy(view.client, 'request');
        const index = notebook.cellCount;
        try {
            await vscode.commands.executeCommand(
                'r.runSelection',
                `local({
  old <- par(mfrow=c(2,4), mar=c(3,3,2,2)); on.exit(par(old))
  set.seed(123)
  for (group in 1:2) for (metric in 1:4) {
    values <- apply(matrix(rnorm(900), ncol=3), 2, cumsum)
    values <- sweep(values, 1, values[,1], "-")
    matplot(values, type="n", main=paste("Metric", (group-1)*4+metric))
    abline(v=seq(30,300,by=30), col="gray92")
    matlines(values, lty=1, lwd=1.2)
    legend("topleft", c("alpha","beta","gamma"), col=1:3, lty=1, bty="n")
    Sys.sleep(0.3)
  }
  for (i in 1:3) { cat("progress", i, "\\n"); Sys.sleep(0.15) }
})`,
            );
            const plot = (): vscode.NotebookCellOutput | undefined =>
                notebook.cellCount > index
                    ? notebook
                          .cellAt(index)
                          .outputs.find((output) => typeof output.metadata?.rDisplayId === 'string')
                    : undefined;
            await until(() => !!plot());
            // VS Code rematerializes the API object on item changes. Its output
            // ID is the identity delivered to the notebook renderer.
            const outputId = (): string =>
                (plot() as vscode.NotebookCellOutput & { id: string }).id;
            const first = outputId();
            assert.strictEqual(typeof first, 'string');
            const finalSvg = (): string =>
                Buffer.from(
                    plot()?.items.find((item) => item.mime === 'image/svg+xml')?.data ?? [],
                ).toString();
            await until(
                () =>
                    notebook.cellAt(index).executionSummary?.success === true &&
                    finalSvg().includes('Metric 8'),
            );
            assert.strictEqual(
                outputId(),
                first,
                'All partial and final frames must retain the renderer output identity',
            );
            for (let panel = 1; panel <= 8; panel++) {
                assert.match(finalSvg(), new RegExp(`Metric ${panel}`));
            }
            const assets = requests
                .getCalls()
                .filter((call) => call.args[0] === 'asset')
                .map((call) => String(call.args[1]?.id));
            assert.ok(assets.length >= 2, 'Exercise multiple partial snapshots');
            assert.strictEqual(
                assets.length,
                new Set(assets).size,
                'Console and completion updates must reuse encoded plot assets',
            );
        } finally {
            requests.restore();
        }
    });

    test('groups two four-panel plot pages and exports every page without transient URLs', async function () {
        if (!manifests[0].capabilities.jgd) {
            this.skip();
        }
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        const saved = sinon.stub(vscode.window, 'showSaveDialog');
        const format = sinon.stub(vscode.window, 'showQuickPick');
        try {
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
            const index = notebook.cellCount;
            await vscode.commands.executeCommand(
                'r.runSelection',
                `par(mfrow=c(2,2), mar=c(3,3,2,2))
for (i in 1:8) { plot(rnorm(100)); title(main=paste("Plot", i)) }
par(mfrow=c(1,1))`,
            );
            const displays = (): Record<string, unknown>[] =>
                notebook
                    .cellAt(index)
                    .outputs.flatMap((output) => output.items)
                    .filter((item) => item.mime === DISPLAY_MIME)
                    .map(
                        (item) =>
                            JSON.parse(Buffer.from(item.data).toString()) as Record<
                                string,
                                unknown
                            >,
                    );
            await until(
                () =>
                    notebook.cellCount > index &&
                    notebook.cellAt(index).executionSummary?.success === true &&
                    displays().some(
                        (display) => Array.isArray(display.pages) && display.pages.length === 2,
                    ),
            );
            assert.strictEqual(displays().filter((display) => display.kind === 'plot').length, 1);
            const gallery = displays().find((display) => display.kind === 'plot');
            assert.ok(gallery);
            const pages = gallery.pages as Record<string, unknown>[];
            const context = bundleContext();
            const manager = interactiveManager(context) as unknown as {
                rendererMessage(
                    editor: vscode.NotebookEditor,
                    message: Record<string, unknown>,
                ): Promise<void>;
            };
            const editor = vscode.window.visibleNotebookEditors.find(
                (editor) => editor.notebook === notebook,
            );
            assert.ok(editor);
            const message = {
                displayId: gallery.displayId,
                generation: gallery.generation,
                action: 'plotPage',
                selectedPlot: pages[0].displayId,
            };
            await manager.rendererMessage(editor, message);
            const preferenceKey = `${manifests[0].id}:${String(gallery.generation)}:${String(gallery.displayId)}`;
            const preferences = (): Map<string, { selectedPlot: string }> =>
                new Map(context.workspaceState.get('r.interactive.outputViews', []));
            assert.strictEqual(preferences().get(preferenceKey)?.selectedPlot, pages[0].displayId);
            await manager.rendererMessage(editor, {
                ...message,
                selectedPlot: 'another-cells-plot',
            });
            assert.strictEqual(
                preferences().get(preferenceKey)?.selectedPlot,
                pages[0].displayId,
                'A plot preference cannot target another cell',
            );
            const executionId: unknown = notebook.cellAt(index).metadata.rExecutionId;
            await vscode.commands.executeCommand('r.interactive.detach', notebook.uri);
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
            const restored = vscode.workspace.notebookDocuments.find(
                (doc) => doc.metadata.rSessionId === manifests[0].id,
            );
            assert.ok(restored);
            const restoredCell = (): vscode.NotebookCell | undefined =>
                restored.getCells().find((cell) => cell.metadata.rExecutionId === executionId);
            await until(
                () =>
                    !!restoredCell()?.outputs.some((output) =>
                        output.items.some((item) => item.mime === DISPLAY_MIME),
                    ),
            );
            const restoredGallery = restoredCell()
                ?.outputs.flatMap((output) => output.items)
                .find((item) => item.mime === DISPLAY_MIME);
            assert.ok(restoredGallery);
            assert.strictEqual(
                (
                    JSON.parse(Buffer.from(restoredGallery.data).toString()) as Record<
                        string,
                        unknown
                    >
                ).selectedPlot,
                pages[0].displayId,
            );
            for (const extension of ['rnb', 'ipynb', 'html']) {
                const file = path.join(root, `gallery.${extension}`);
                saved.resolves(vscode.Uri.file(file));
                format.resolves({ label: extension, format: extension } as vscode.QuickPickItem);
                await vscode.commands.executeCommand('r.interactive.export', restored.uri);
                if (extension === 'rnb') {
                    const report = new InteractiveSerializer().deserializeNotebook(
                        fs.readFileSync(file),
                    );
                    const gallery = report.cells
                        .at(-1)
                        ?.outputs?.flatMap((output) => output.items)
                        .filter((item) => item.mime === DISPLAY_MIME)
                        .map(
                            (item) =>
                                JSON.parse(Buffer.from(item.data).toString()) as Record<
                                    string,
                                    unknown
                                >,
                        )
                        .find((item) => item.kind === 'plot');
                    assert.ok(gallery);
                    assert.strictEqual(gallery.connected, false);
                    assert.strictEqual(gallery.selectedPlot, message.selectedPlot);
                    const pages = gallery.pages as Record<string, unknown>[];
                    assert.strictEqual(pages.length, 2);
                    for (const [pageIndex, page] of pages.entries()) {
                        assert.strictEqual(page.url, undefined);
                        assert.strictEqual(page.connected, false);
                        const svg = Buffer.from(String(page.svgData), 'base64').toString();
                        for (let panel = 1; panel <= 4; panel++) {
                            assert.ok(svg.includes(`Plot ${pageIndex * 4 + panel}`));
                        }
                    }
                } else if (extension === 'ipynb') {
                    const report = JSON.parse(fs.readFileSync(file, 'utf8')) as {
                        cells: { outputs: { data?: Record<string, string> }[] }[];
                    };
                    const last = report.cells.at(-1);
                    assert.ok(last);
                    const plots = last.outputs.filter((output) => output.data?.['image/svg+xml']);
                    assert.strictEqual(plots.length, 2);
                    assert.match(String(plots[0].data?.['image/svg+xml']), /Plot 1/);
                    assert.match(String(plots[1].data?.['image/svg+xml']), /Plot 8/);
                } else {
                    const html = fs.readFileSync(file, 'utf8').split('<section>').at(-1) ?? '';
                    assert.strictEqual((html.match(/<img /g) ?? []).length, 2);
                }
            }
            sinon.assert.notCalled(errors);
        } finally {
            errors.restore();
            saved.restore();
            format.restore();
        }
    });

    test('exports large compressed plots to portable notebooks and ordinary SVG report assets', async function () {
        if (!manifests[0].capabilities.jgd) {
            this.skip();
        }
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        const saved = sinon.stub(vscode.window, 'showSaveDialog');
        const format = sinon.stub(vscode.window, 'showQuickPick');
        const info = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
        try {
            const index = notebook.cellCount;
            await vscode.commands.executeCommand(
                'r.runSelection',
                'plot(seq_len(22000), main="Large portable plot")',
            );
            await until(
                () =>
                    notebook.cellCount > index &&
                    notebook.cellAt(index).executionSummary?.success === true,
            );
            const plot = (): Record<string, unknown> | undefined =>
                notebook
                    .cellAt(index)
                    .outputs.flatMap((output) => output.items)
                    .filter((item) => item.mime === DISPLAY_MIME)
                    .map(
                        (item) =>
                            JSON.parse(Buffer.from(item.data).toString()) as Record<
                                string,
                                unknown
                            >,
                    )
                    .find((data) => data.kind === 'plot');
            await until(() => !!plot());
            const display = plot();
            assert.ok(display);
            const id = String(display.svg),
                assetRoot = path.join(root, manifests[0].id, 'assets');
            const svg = readAsset(assetRoot, id).toString();
            assert.ok(
                Buffer.byteLength(svg) > 2 * 1024 * 1024,
                'Exercise plots too large for the asset RPC',
            );
            assert.ok(id.endsWith('.svg.gz'));
            for (const extension of ['rnb', 'ipynb', 'html']) {
                const file = path.join(root, `report.${extension}`);
                saved.resolves(vscode.Uri.file(file));
                format.resolves({ label: extension, format: extension } as vscode.QuickPickItem);
                await vscode.commands.executeCommand('r.interactive.export', notebook.uri);
                sinon.assert.notCalled(errors);
                if (extension === 'html') {
                    assert.strictEqual(
                        fs.readFileSync(path.join(file + '.assets', exportedAssetName(id)), 'utf8'),
                        svg,
                    );
                    assert.ok(fs.readFileSync(file, 'utf8').includes(exportedAssetName(id)));
                } else if (extension === 'rnb') {
                    const report = new InteractiveSerializer().deserializeNotebook(
                        fs.readFileSync(file),
                    );
                    assert.ok(
                        report.cells.some((cell) =>
                            cell.outputs?.some((output) =>
                                output.items.some(
                                    (item) =>
                                        item.mime === 'image/svg+xml' &&
                                        Buffer.from(item.data).toString() === svg,
                                ),
                            ),
                        ),
                    );
                } else {
                    const report = JSON.parse(fs.readFileSync(file, 'utf8')) as {
                        cells: { outputs: { data?: Record<string, string> }[] }[];
                    };
                    assert.ok(
                        report.cells.some((cell) =>
                            cell.outputs.some((output) => output.data?.['image/svg+xml'] === svg),
                        ),
                    );
                }
            }
            await vscode.commands.executeCommand('r.interactive.cleanAssets', notebook.uri);
            assert.ok(info.calledOnce);
            assert.strictEqual(readAsset(assetRoot, id).toString(), svg);
            sinon.assert.notCalled(errors);
        } finally {
            errors.restore();
            saved.restore();
            format.restore();
            info.restore();
        }
    });
    test('applies asset quota settings to connected sessions without restarting R', async () => {
        const configuration = vscode.workspace.getConfiguration('r');
        const previous = configuration.inspect<number>('interactive.maxAssetSizeMiB')?.globalValue;
        const client = new AgentClient(manifests[0]);
        await client.connect();
        const pid = manifests[0].rPid;
        try {
            await configuration.update(
                'interactive.maxAssetSizeMiB',
                64.1,
                vscode.ConfigurationTarget.Global,
            );
            const expectedBytes = Math.floor(64.1 * 1024 * 1024);
            let stats: AssetStorageStats | undefined;
            const deadline = Date.now() + 10000;
            do {
                stats = await client.request<AssetStorageStats>('assetStorage');
                if (stats.limitBytes === expectedBytes) {
                    break;
                }
                await new Promise((resolve) => setTimeout(resolve, 50));
            } while (Date.now() < deadline);
            assert.strictEqual(stats.limitBytes, expectedBytes);
            assert.strictEqual((await client.snapshot()).manifest.rPid, pid);
            const config = JSON.parse(
                fs.readFileSync(path.join(root, manifests[0].id, 'config.json'), 'utf8'),
            ) as AgentConfig;
            assert.strictEqual(config.maxAssetBytes, expectedBytes);
        } finally {
            await configuration.update(
                'interactive.maxAssetSizeMiB',
                previous,
                vscode.ConfigurationTarget.Global,
            );
            client.close();
        }
    });
    test('clearing completed cells preserves drafts, running output, and durable history', async () => {
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const index = notebook.cellCount;
        const edit = new vscode.WorkspaceEdit();
        edit.set(notebook.uri, [
            vscode.NotebookEdit.insertCells(index, [
                new vscode.NotebookCellData(
                    vscode.NotebookCellKind.Code,
                    'Sys.sleep(2); cat("retained-after-clear")',
                    'r',
                ),
                new vscode.NotebookCellData(
                    vscode.NotebookCellKind.Code,
                    '# unfinished draft',
                    'r',
                ),
            ]),
        ]);
        await vscode.workspace.applyEdit(edit);
        await vscode.commands.executeCommand('notebook.cell.execute', {
            ranges: [{ start: index, end: index + 1 }],
            document: notebook.uri,
        });
        await until(() => manifests[0].status === 'busy');
        const manager = interactiveManager() as unknown as {
            views: Map<
                string,
                {
                    client: AgentClient;
                    model: Transcript;
                    outputState?: NotebookOutputState;
                }
            >;
        };
        const view = [...manager.views.values()].find(
            (view) => view.client.manifest.id === manifests[0].id,
        );
        assert.ok(view);
        const removedStreams = [...view.model.cells.values()]
            .filter((cell) => !['queued', 'running', 'unknown'].includes(cell.record.state))
            .flatMap((cell) =>
                cell.outputs.flatMap((output) => (output.stream ? [output.stream] : [])),
            );
        assert.ok(removedStreams.length, 'Exercise clearing completed console output');
        await vscode.commands.executeCommand('r.interactive.clear', notebook.uri);
        for (const stream of removedStreams) {
            assert.strictEqual(
                view.outputState?.get(stream.snapshot()),
                undefined,
                'Clearing cells must release their notebook delivery handles and buffers',
            );
        }
        assert.ok(
            notebook.getCells().some((cell) => cell.document.getText() === '# unfinished draft'),
        );
        assert.ok(
            !notebook
                .getCells()
                .some((cell) => cell.document.getText().includes('editor_value <- 42')),
        );
        await until(() =>
            notebook
                .getCells()
                .some((cell) =>
                    cell.outputs.some((output) =>
                        output.items.some((item) =>
                            Buffer.from(item.data).toString().includes('retained-after-clear'),
                        ),
                    ),
                ),
        );
        const client = new AgentClient(manifests[0]);
        await client.connect();
        try {
            assert.ok(
                (await client.snapshot()).executions.some((record) =>
                    record.code.includes('editor_value <- 42'),
                ),
            );
        } finally {
            client.close();
        }
    });
    test('keeps independent notebooks and reconnects to the original R environment', async () => {
        await vscode.commands.executeCommand('r.interactive.open', manifests[1]);
        const documents = vscode.workspace.notebookDocuments.filter((doc) =>
            manifests.some((m) => m.id === doc.metadata.rSessionId),
        );
        assert.strictEqual(documents.length, 2);
        await vscode.commands.executeCommand('r.interactive.detach');
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const client = new AgentClient(manifests[0]);
        try {
            await client.connect();
            const snapshot = await client.snapshot();
            assert.ok(snapshot.executions.some((record) => record.code.includes('editor_value')));
            assert.ok(snapshot.workspace?.globalenv);
        } finally {
            client.close();
        }
    });
    test('Workspace follows native focus and bound sources, and actions retain their displayed owner', async () => {
        const workspace = workspaceProvider;
        let inspectedClient: AgentClient | undefined;
        let agentRequestsTraced = false;
        // Failure output also goes to files that the CI uploads only when the
        // job fails, and passing runs delete them.
        const diagnosticsBase = path.join(
            extensionRoot,
            '.vscode-test',
            'user-data',
            'interactive-tests',
            'logs',
            'test-diagnostics',
            `workspace-focus-${new Date().toISOString().replace(/[:.]/g, '-')}`,
        );
        const reportFile = `${diagnosticsBase}.diagnostics.log`;
        const processFile = `${diagnosticsBase}.processes.log`;
        // This test has timed out on macOS while VS Code commands took seconds
        // to return. Sample this extension host and, on macOS, a minimal
        // renderer round trip and the processes from outside VS Code, so a
        // failure shows which side stalled. The probe uses the original
        // executeCommand and is not traced with the test's own commands.
        const executeCommand = vscode.commands.executeCommand.bind(vscode.commands);
        // Diagnostics are best effort: their own errors are reported with a
        // failure and never fail the test.
        const diagnosticsErrors: string[] = [];
        const bestEffort = async <T>(name: string, action: () => T | Promise<T>) => {
            try {
                return await action();
            } catch (error) {
                diagnosticsErrors.push(`${name}: ${String(error)}`);
                return undefined;
            }
        };
        const sampler = new StallSampler({
            probe:
                process.platform === 'darwin'
                    ? // The renderer's noop command makes the round trip without
                      // changing state, such as a context key.
                      () => executeCommand('noop')
                    : undefined,
        });
        const monitor =
            process.platform === 'darwin'
                ? await bestEffort('start process monitor', () => startProcessMonitor(processFile))
                : undefined;
        await bestEffort('start sampler', () => sampler.start());
        stopWorkspaceFocusSampling = async (failed) => {
            sampler.stop();
            const stopped = await bestEffort('stop process monitor', async () => {
                await monitor?.stop();
                return true;
            });
            if (failed) {
                // The report was written before this cleanup.
                diagnostics.appendAfterReport('cleanup', {
                    processMonitor: monitor?.status() ?? null,
                    diagnosticsErrors,
                });
            } else if (stopped) {
                await bestEffort('remove diagnostics', () => {
                    fs.rmSync(reportFile, { force: true });
                    fs.rmSync(processFile, { force: true });
                });
            }
        };
        const diagnostics = new FailureDiagnostics(
            'Workspace focus and displayed owner',
            () => ({
                agentRequestsTraced,
                activeEditor: vscode.window.activeTextEditor?.document.uri.toString() ?? null,
                activeNotebook: vscode.window.activeNotebookEditor?.notebook.uri.toString() ?? null,
                notebookSession: vscode.window.activeNotebookEditor?.notebook.metadata
                    .rSessionId as unknown,
                owner: workspace().owner?.sessionId,
                markerLength: workspace().data?.globalenv.workspace_marker?.length,
                sessions: manifests.map(({ id, generation, status, rPid }) => ({
                    id,
                    generation,
                    status,
                    rPid,
                })),
                inspectionClient: inspectedClient
                    ? {
                          connected: inspectedClient.connected,
                          control: inspectedClient.control,
                          session: inspectedClient.manifest.id,
                          generation: inspectedClient.manifest.generation,
                          status: inspectedClient.manifest.status,
                      }
                    : null,
            }),
            { reportFile },
        );
        diagnostics.attach('extension host samples', () => sampler.snapshot());
        diagnostics.attach('process monitor', () => monitor?.status() ?? null);
        diagnostics.attach('diagnostics errors', () => diagnosticsErrors);
        testDiagnostics = diagnostics;
        const step = <T>(name: string, operation: () => PromiseLike<T>) =>
            diagnostics.trace(name, operation);
        // Time the VS Code commands, notebook edits, and agent requests made
        // during each step, including those the extension makes, so that a slow
        // step can be broken down. The wrappers only observe the original calls,
        // and teardown removes them.
        const restores: (() => void)[] = [];
        // After a Mocha timeout this body keeps running past teardown, so a
        // wrapper installed then would never be removed.
        let tracingRestored = false;
        restoreWorkspaceFocusTracing = () => {
            tracingRestored = true;
            for (const restore of restores.splice(0).reverse()) {
                restore();
            }
        };
        const traceCalls = <T extends object>(
            owner: T,
            key: keyof T & string,
            name: (args: unknown[]) => string,
        ): void => {
            if (tracingRestored) {
                return;
            }
            const target = owner as Record<string, unknown>;
            const original = target[key] as (...args: unknown[]) => PromiseLike<unknown>;
            target[key] = function (this: unknown, ...args: unknown[]) {
                return diagnostics.trace(name(args), () => original.apply(this, args), {
                    reportOnReject: false,
                });
            };
            restores.push(() => {
                target[key] = original;
            });
        };
        traceCalls(vscode.commands, 'executeCommand', ([id, key]) =>
            id === 'setContext' ? `command setContext ${String(key)}` : `command ${String(id)}`,
        );
        traceCalls(vscode.workspace, 'applyEdit', () => 'workspace.applyEdit');
        // The extension is bundled separately from this test, so wrap the
        // prototype of a client it created once a view exists.
        const traceAgentRequests = (): void => {
            if (agentRequestsTraced) {
                return;
            }
            const manager = interactiveManager() as unknown as {
                views: Map<string, { client: object }>;
            };
            const client = [...manager.views.values()][0]?.client;
            if (!client) {
                return;
            }
            traceCalls(
                Object.getPrototypeOf(client) as { request: unknown },
                'request',
                ([method]) => `agent ${String(method)}`,
            );
            agentRequestsTraced = true;
        };
        const nodes = async (): Promise<GlobalEnvItem[]> => {
            const provider = workspace();
            const root = (await step('workspace roots', () => provider.getChildren())).find(
                (item) => item.id === 'globalenv',
            );
            return (await step('workspace variables', () =>
                provider.getChildren(root),
            )) as GlobalEnvItem[];
        };
        const focus = async (index: number): Promise<void> => {
            await step(`focus ${index}: r.interactive.open`, () =>
                vscode.commands.executeCommand('r.interactive.open', manifests[index]),
            );
            traceAgentRequests();
            const notebook = vscode.workspace.notebookDocuments.find(
                (doc) => doc.metadata.rSessionId === manifests[index].id,
            );
            assert.ok(notebook);
            await step(`focus ${index}: interactive.open`, () =>
                vscode.commands.executeCommand(
                    'interactive.open',
                    { preserveFocus: false },
                    notebook.uri,
                ),
            );
            await step(`focus ${index}: interactive.input.focus`, () =>
                vscode.commands.executeCommand('interactive.input.focus'),
            );
            await step(`focus ${index}: owner`, () =>
                until(
                    () =>
                        workspace().owner?.sessionId ===
                        `${manifests[index].id}:${manifests[index].generation}`,
                ),
            );
        };
        for (const index of [0, 1]) {
            await focus(index);
            await step(`session ${index}: r.runSelection`, () =>
                vscode.commands.executeCommand(
                    'r.runSelection',
                    `workspace_marker <- rep(${index}, ${index + 1}); workspace_list <- list(owner = ${index})`,
                ),
            );
            await step(`session ${index}: workspace marker`, () =>
                until(() => workspace().data?.globalenv.workspace_marker?.length === index + 1),
            );
        }
        await focus(0);
        const oldNode = (await nodes()).find((node) => node.label === 'workspace_marker');
        assert.ok(oldNode);
        const source = await step('open source document', () =>
            vscode.workspace.openTextDocument({
                language: 'r',
                content: 'workspace_marker',
            }),
        );
        await step('show source document', () => vscode.window.showTextDocument(source));
        await step('bind source document', () =>
            vscode.commands.executeCommand('r.interactive.bindDocument'),
        );
        await focus(1);
        await step('show source document', () => vscode.window.showTextDocument(source));
        await step('bound source owner', () => until(() => workspace().owner === oldNode.owner));
        assert.strictEqual(workspace().data?.globalenv.workspace_marker.length, 1);
        // Focus changes and workspace notifications for the same owner invalidate
        // child pages; the provider then discards in-flight replies and asks the
        // tree to refetch. Refetch like the tree does, but only after such an
        // invalidation, so an empty reply from a stable tree still fails.
        const provider = workspace();
        const invalidations: string[] = [];
        let children: vscode.TreeItem[] = [];
        for (let attempt = 1; ; attempt++) {
            const list = (await nodes()).find((node) => node.label === 'workspace_list');
            assert.ok(list);
            assert.strictEqual(list.owner, oldNode.owner);
            let invalidated = false;
            const listener = provider.onDidChangeTreeData(() => {
                invalidated = true;
            });
            try {
                children = await step('workspace list children', () => provider.getChildren(list));
            } finally {
                listener.dispose();
            }
            if (!invalidated) {
                break;
            }
            invalidations.push(`attempt ${attempt}: ${children.length} children`);
            assert.ok(
                attempt < 5,
                `Workspace children were invalidated during every fetch: ${invalidations.join(', ')}`,
            );
        }
        assert.strictEqual(provider.owner, oldNode.owner);
        assert.ok(
            children.some((child) => String(child.description).includes('0')),
            JSON.stringify({
                expectedOwner: oldNode.owner?.sessionId,
                owner: provider.owner?.sessionId,
                invalidations,
                displayedList: provider.data?.globalenv.workspace_list,
                returnedChildren: children.map((child) => ({
                    label: child.label,
                    description: child.description,
                })),
            }),
        );
        await focus(1);
        await step('remove displayed node', () =>
            vscode.commands.executeCommand('r.workspaceViewer.remove', oldNode),
        );
        const firstClient = new AgentClient(manifests[0]);
        inspectedClient = firstClient;
        await step('inspection client connect', () => firstClient.connect({ claim: false }));
        try {
            let removed = false;
            const deadline = Date.now() + 10000;
            while (!removed && Date.now() < deadline) {
                removed = !(
                    (await step('removal snapshot', () => firstClient.snapshot())).workspace as
                        | WorkspaceData
                        | undefined
                )?.globalenv.workspace_marker;
                if (!removed) {
                    await step(
                        'removal poll interval',
                        () => new Promise((resolve) => setTimeout(resolve, 50)),
                    );
                }
            }
            assert.ok(removed, 'Remove applies to the displayed node owner');
            assert.strictEqual(
                workspace().owner?.sessionId,
                `${manifests[1].id}:${manifests[1].generation}`,
            );
            assert.strictEqual(workspace().data?.globalenv.workspace_marker.length, 2);
        } finally {
            firstClient.close();
        }
        // Closing/detaching an active view must not leave live-looking objects behind.
        await step('detach second session', () =>
            vscode.commands.executeCommand('r.interactive.detach', manifests[1]),
        );
        assert.strictEqual(workspace().owner, undefined);
        assert.deepStrictEqual(await nodes(), []);
        await step('restore first session', () =>
            vscode.commands.executeCommand('r.interactive.open', manifests[0]),
        );
    });
    test('native toolbar actions target their notebook while another session is active', async () => {
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        await vscode.commands.executeCommand('r.interactive.open', manifests[1]);
        // VS Code serializes the notebook toolbar's editor to { notebookUri }.
        const target = {
            notebookEditor: { notebookUri: notebook.uri },
            source: 'notebookToolbar',
            ui: true,
        };
        const originalName = manifests[0].label;
        const otherName = manifests[1].label;
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        const confirm = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        const picker = sinon.stub(vscode.window, 'showQuickPick').resolves({
            label: 'Rename…',
            command: 'r.interactive.rename',
        } as vscode.QuickPickItem);
        const input = sinon.stub(vscode.window, 'showInputBox').resolves('Toolbar target');
        try {
            await vscode.commands.executeCommand('r.interactive.sessionActions', target);
            sinon.assert.notCalled(errors);
            assert.strictEqual(picker.firstCall.args[1]?.title, `Session: ${originalName}`);
            assert.strictEqual(input.firstCall.args[0]?.value, originalName);
            assert.strictEqual(manifests[0].label, 'Toolbar target');
            assert.strictEqual(manifests[1].label, otherName);
            await vscode.commands.executeCommand('r.interactive.restart', target);
            assert.match(confirm.lastCall.args[0], /Toolbar target/);
            await vscode.commands.executeCommand('r.interactive.stop', target);
            assert.match(confirm.lastCall.args[0], /Toolbar target/);
            assert.strictEqual(
                manifests[0].status,
                'idle',
                'Cancelling a confirmation must leave R alive',
            );
            assert.strictEqual(manifests[1].status, 'idle');
            sinon.assert.notCalled(errors);
            await vscode.commands.executeCommand('r.interactive.rename', target, originalName);
        } finally {
            errors.restore();
            confirm.restore();
            picker.restore();
            input.restore();
        }
    });
    test('toolbar actions never fall back to another session for an unrelated notebook', async () => {
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        const confirm = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        try {
            await vscode.commands.executeCommand('r.interactive.stop', {
                notebookEditor: { notebookUri: vscode.Uri.parse('untitled:unrelated.interactive') },
                source: 'notebookToolbar',
                ui: true,
            });
            sinon.assert.calledOnce(errors);
            assert.match(errors.firstCall.args[0], /not connected to an R Interactive session/);
            sinon.assert.notCalled(confirm);
        } finally {
            errors.restore();
            confirm.restore();
        }
    });
    test('session actions target their tree entry even when another session is active', async () => {
        await vscode.commands.executeCommand('r.interactive.open', manifests[1]);
        const secondName = manifests[1].label;
        await vscode.commands.executeCommand(
            'r.interactive.rename',
            manifests[0],
            'Renamed first session',
        );
        assert.strictEqual(manifests[0].label, 'Renamed first session');
        assert.strictEqual(manifests[1].label, secondName);
        await vscode.commands.executeCommand('r.interactive.detach', manifests[0]);
        const second = new AgentClient(manifests[1]);
        await second.connect();
        try {
            assert.strictEqual(
                second.control,
                false,
                'The second session must remain controlled by its original window',
            );
        } finally {
            second.close();
        }
    });
    test('Stop Session adds one notice to its own notebook and source execution can choose a live replacement', async () => {
        await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
        const source = await vscode.workspace.openTextDocument({
            language: 'r',
            content: 'replacement_target_value <- 7',
        });
        await vscode.window.showTextDocument(source);
        await vscode.commands.executeCommand('r.interactive.bindDocument');
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === manifests[0].id,
        );
        assert.ok(notebook);
        const confirmation = sinon
            .stub(vscode.window, 'showWarningMessage')
            .resolves('Stop Session' as unknown as vscode.MessageItem);
        const picker = sinon.stub(vscode.window, 'showQuickPick').resolves({
            label: manifests[1].label,
            manifest: manifests[1],
        } as vscode.QuickPickItem);
        const info = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
        const displaysOf = (outputs: readonly vscode.NotebookCellOutput[]) =>
            outputs
                .flatMap((output) => output.items)
                .filter((item) => item.mime === DISPLAY_MIME)
                .map(
                    (item) =>
                        JSON.parse(Buffer.from(item.data).toString()) as Record<string, unknown>,
                );
        // Record when the stop notice and display updates reach the notebook, so
        // a timeout reports which displays stayed running and what was pending.
        const stopped = Date.now();
        const timeline: string[] = [];
        const changes = vscode.workspace.onDidChangeNotebookDocument((event) => {
            if (event.notebook !== notebook) {
                return;
            }
            const at = `${Date.now() - stopped}ms`;
            for (const change of event.contentChanges) {
                for (const cell of change.addedCells) {
                    if (cell.metadata.rNoticeKind) {
                        timeline.push(`${at} notice ${String(cell.metadata.rNoticeKind)}`);
                    }
                }
            }
            for (const change of event.cellChanges) {
                const running =
                    change.outputs && displaysOf(change.outputs).map((data) => data.running);
                if (running?.length) {
                    timeline.push(`${at} cell ${change.cell.index} running=${running.join(',')}`);
                }
            }
        });
        const displayDiagnostics = (): string => {
            const manager = interactiveManager() as unknown as {
                views: Map<
                    string,
                    {
                        notebook: vscode.NotebookDocument;
                        client: AgentClient;
                        executions: Map<string, unknown>;
                        outputQueue: {
                            pending: Set<string>;
                            running?: Promise<void>;
                            timer?: NodeJS.Timeout;
                            paused: number;
                            disposed: boolean;
                        };
                    }
                >;
            };
            const view = [...manager.views.values()].find((item) => item.notebook === notebook);
            const queue = view?.outputQueue;
            return [
                `Timed out waiting for every display to stop running after ${Date.now() - stopped}ms`,
                `displays: ${JSON.stringify(
                    notebook.getCells().flatMap((cell) =>
                        displaysOf(cell.outputs).map((data) => ({
                            cell: cell.index,
                            executionId: String(cell.metadata.rExecutionId),
                            kind: data.kind,
                            generation: data.generation,
                            running: data.running,
                            connected: data.connected,
                        })),
                    ),
                )}`,
                view
                    ? `view: status=${view.client.manifest.status} connected=${view.client.connected} executions=${view.executions.size}`
                    : 'view: none',
                queue
                    ? `queue: pending=${JSON.stringify([...queue.pending])} running=${queue.running !== undefined} timer=${queue.timer !== undefined} paused=${queue.paused} disposed=${queue.disposed}`
                    : 'queue: none',
                `timeline: ${timeline.join('; ') || 'none'}`,
            ].join('\n');
        };
        try {
            await vscode.commands.executeCommand('r.interactive.stop', notebook.uri);
            await until(() =>
                notebook.getCells().some((cell) => cell.metadata.rNoticeKind === 'stopped'),
            );
            const displays = (): Record<string, unknown>[] =>
                notebook.getCells().flatMap((cell) => displaysOf(cell.outputs));
            await until(
                () => displays().length > 0 && displays().every((data) => data.running === false),
                displayDiagnostics,
            );
            const ended = manifests[0].ended;
            assert.ok(typeof ended === 'number' && ended >= manifests[0].created);
            assert.strictEqual(
                (
                    JSON.parse(
                        fs.readFileSync(path.join(root, manifests[0].id, 'manifest.json'), 'utf8'),
                    ) as SessionManifest
                ).ended,
                ended,
            );
            const notice = notebook
                .getCells()
                .find((cell) => cell.metadata.rNoticeKind === 'stopped');
            const drafts = vscode.workspace.textDocuments.filter(
                (doc) => doc.uri.scheme === 'vscode-interactive-input',
            );
            const contents = drafts.map((doc) => doc.getText());
            await vscode.commands.executeCommand('r.interactive.reuseCell', notice);
            assert.deepStrictEqual(
                drafts.map((doc) => doc.getText()),
                contents,
                'A lifecycle notice must not become executable R code',
            );
            assert.match(info.lastCall.args[0], /Select an R code cell/);
            await vscode.commands.executeCommand('r.interactive.source', notice);
            assert.match(info.lastCall.args[0], /no source location/);
            await vscode.commands.executeCommand('r.interactive.stop', notebook.uri);
            assert.strictEqual(
                manifests[0].ended,
                ended,
                'Repeated Stop must not extend the recorded lifetime',
            );
            assert.strictEqual(
                notebook.getCells().filter((cell) => cell.metadata.rNoticeKind === 'stopped')
                    .length,
                1,
            );
            assert.notStrictEqual(manifests[1].status, 'exited');
            await vscode.commands.executeCommand('r.runSelection', 'replacement_target_value <- 7');
            sinon.assert.calledOnce(picker);
            const choices = (await picker.firstCall.args[0]) as (vscode.QuickPickItem & {
                manifest?: SessionManifest;
            })[];
            assert.ok(!choices.some((item) => item.manifest?.id === manifests[0].id));
            const client = new AgentClient(manifests[1]);
            await client.connect();
            try {
                assert.ok(
                    (await client.snapshot()).executions.some(
                        (record) => record.code === 'replacement_target_value <- 7',
                    ),
                );
            } finally {
                client.close();
            }
        } finally {
            changes.dispose();
            confirmation.restore();
            picker.restore();
            info.restore();
        }
    });

    test('restart keeps the window, drafts, transcript, bindings and kernel through multiple R processes', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const restartTimeouts = {
            'cancelled restart': 30000,
            'missing arf': 30000,
            'missing host Node': 30000,
            'missing Node override': 30000,
            'missing tmux': 30000,
            // Runtime preparation precedes supervisor launch, so even this
            // failed restart can be the first to install bundled sess.
            'failed tmux launch': 90000,
            'coalesced restart': 90000,
            'second restart': 60000,
        };
        // Keep the original two-minute allowance for transcript, settings,
        // routing and exports, with separate restart budgets and 30s for cleanup.
        this.timeout(
            120000 + Object.values(restartTimeouts).reduce((sum, value) => sum + value, 0) + 30000,
        );
        const restartPhase = async (
            name: keyof typeof restartTimeouts,
            action: () => Thenable<unknown>,
        ): Promise<void> => {
            const started = Date.now();
            const timeout = restartTimeouts[name];
            let timer: ReturnType<typeof setTimeout> | undefined;
            console.log(`[restart test] Starting ${name} (budget ${timeout}ms)`);
            try {
                await Promise.race([
                    Promise.resolve().then(action),
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(
                            () =>
                                reject(
                                    new Error(`Restart test phase "${name}" exceeded ${timeout}ms`),
                                ),
                            timeout,
                        );
                    }),
                ]);
                console.log(`[restart test] Completed ${name} in ${Date.now() - started}ms`);
            } catch (error) {
                console.error(`[restart test] Failed ${name} after ${Date.now() - started}ms`);
                throw error;
            } finally {
                clearTimeout(timer);
            }
        };
        const original = manifests[1];
        await vscode.commands.executeCommand('r.interactive.detach', original);
        const created = sinon.spy(vscode.notebooks, 'createNotebookController');
        let restartController: vscode.NotebookController;
        try {
            await vscode.commands.executeCommand('r.interactive.open', original);
            const native = created.returnValues.find(
                (value) => value.notebookType === 'interactive',
            );
            assert.ok(native);
            restartController = native;
        } finally {
            created.restore();
        }
        const notebook = vscode.workspace.notebookDocuments.find(
            (doc) => doc.metadata.rSessionId === original.id,
        );
        assert.ok(notebook);
        const beforeCode =
            'before_restart <- 42; cat("before restart"); data.frame(x=1:50); plot(1:3)';
        await vscode.commands.executeCommand('r.runSelection', beforeCode);
        await until(() =>
            notebook
                .getCells()
                .some(
                    (cell) =>
                        cell.document.getText() === beforeCode &&
                        cell.executionSummary?.success === true,
                ),
        );
        const oldCell = notebook.getCells().find((cell) => cell.document.getText() === beforeCode);
        assert.ok(oldCell);
        const displays = (cell: vscode.NotebookCell): Record<string, unknown>[] =>
            cell.outputs
                .flatMap((output) => output.items)
                .filter((item) => item.mime === DISPLAY_MIME)
                .map(
                    (item) =>
                        JSON.parse(Buffer.from(item.data).toString()) as Record<string, unknown>,
                );
        await until(() => displays(oldCell).some((data) => data.kind === 'plot'));
        const oldUri = oldCell.document.uri.toString();
        const oldId = oldCell.metadata.rExecutionId as string;
        const oldCount = notebook.cellCount;
        const windowCount = vscode.workspace.notebookDocuments.length;
        const input = await vscode.commands.executeCommand<{ inputUri: vscode.Uri }>(
            'interactive.open',
            { preserveFocus: true },
            notebook.uri,
            `REditorSupport.r/r-${original.id}-${original.generation}-interactive`,
        );
        const draft = await vscode.workspace.openTextDocument(input.inputUri);
        const edit = new vscode.WorkspaceEdit();
        edit.insert(draft.uri, new vscode.Position(0, 0), 'unsent_draft <- 99');
        edit.insert(
            oldCell.document.uri,
            oldCell.document.positionAt(oldCell.document.getText().length),
            '\n# edited after execution',
        );
        await vscode.workspace.applyEdit(edit);
        const source = await vscode.workspace.openTextDocument({
            language: 'r',
            content: 'cat("bound source")',
        });
        await vscode.window.showTextDocument(source, {
            viewColumn: vscode.ViewColumn.One,
            preserveFocus: false,
        });
        await vscode.commands.executeCommand('r.interactive.bindDocument');
        let sawRestarting = false;
        const change = vscode.workspace.onDidChangeNotebookDocument((event) => {
            if (
                event.notebook === notebook &&
                event.notebook.getCells().some((cell) => cell.metadata.rNoticeKind === 'restarting')
            ) {
                sawRestarting = true;
            }
        });
        const confirmation = sinon
            .stub(vscode.window, 'showWarningMessage')
            .resolves('Restart Session' as unknown as vscode.MessageItem);
        const errors = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        // R shutdown can also emit Language Server notifications; assert only
        // the errors reported by the Interactive manager.
        const interactiveErrors = errors.withArgs(sinon.match(/^R Interactive:/));
        const kernels = sinon.spy(vscode.notebooks, 'createNotebookController');
        let client: AgentClient | undefined;
        let executable: sinon.SinonStub | undefined;
        const supervision = vscode.workspace
            .getConfiguration('r')
            .inspect<string>('interactive.supervision')?.globalValue;
        const previousNode = vscode.workspace
            .getConfiguration('r')
            .inspect<string>('interactive.nodePath')?.globalValue;
        const limitSettings = [
            'interactive.maxOutputSizeMiB',
            'interactive.maxJournalSizeMiB',
            'interactive.maxAssetSizeMiB',
        ];
        const previousLimits = limitSettings.map(
            (key) => vscode.workspace.getConfiguration('r').inspect<number>(key)?.globalValue,
        );
        try {
            // A cancelled restart must leave the process and transcript alone.
            confirmation.resolves(undefined);
            await restartPhase('cancelled restart', () =>
                vscode.commands.executeCommand('r.interactive.restart', notebook.uri),
            );
            assert.strictEqual(notebook.cellCount, oldCount);
            assert.strictEqual(notebook.metadata.rGeneration, original.generation);
            confirmation.resolves('Restart Session' as unknown as vscode.MessageItem);
            // Exercise a missing arf launch configuration against a real live R
            // process: failed preflight must never reach Stop or change its journal.
            const launchFile = path.join(root, original.id, 'config.json');
            const savedLaunch = fs.readFileSync(launchFile, 'utf8');
            const arfSetting = vscode.workspace
                .getConfiguration('r')
                .inspect<string>('interactive.arfPath')?.globalValue;
            try {
                const missingArf = path.join(root, 'removed-arf');
                fs.writeFileSync(
                    launchFile,
                    JSON.stringify({
                        ...(JSON.parse(savedLaunch) as AgentConfig),
                        provider: 'arf',
                        arfPath: missingArf,
                    }),
                );
                await vscode.workspace
                    .getConfiguration('r')
                    .update('interactive.arfPath', missingArf, vscode.ConfigurationTarget.Global);
                confirmation.callsFake((message) =>
                    message.startsWith('Restart R session')
                        ? Promise.resolve('Restart Session' as unknown as vscode.MessageItem)
                        : new Promise(() => {
                              /* Leave the nonmodal warning open. */
                          }),
                );
                await restartPhase('missing arf', () =>
                    vscode.commands.executeCommand('r.interactive.restart', notebook.uri),
                );
                assert.ok(
                    confirmation.args.some((args) =>
                        args[0].includes('The current R session has not been stopped.'),
                    ),
                );
                const stillRunning = JSON.parse(
                    fs.readFileSync(path.join(root, original.id, 'manifest.json'), 'utf8'),
                ) as SessionManifest;
                assert.strictEqual(stillRunning.rPid, original.rPid);
                assert.strictEqual(stillRunning.status, 'idle');
                assert.strictEqual(notebook.metadata.rGeneration, original.generation);
                assert.strictEqual(notebook.cellCount, oldCount);
                assert.ok(
                    restartController.label.endsWith(' · idle'),
                    'An undismissed setup warning must not keep R in Restarting',
                );
                assert.ok(original.rPid);
                process.kill(original.rPid, 0);
                sinon.assert.notCalled(interactiveErrors);
            } finally {
                fs.writeFileSync(launchFile, savedLaunch);
                await vscode.workspace
                    .getConfiguration('r')
                    .update('interactive.arfPath', arfSetting, vscode.ConfigurationTarget.Global);
                confirmation.resolves('Restart Session' as unknown as vscode.MessageItem);
            }
            // A missing Node runtime must be detected before stopping the current R.
            executable = sinon
                .stub(process, 'execPath')
                .value(path.join(root, 'removed-host-runtime'));
            await restartPhase('missing host Node', () =>
                vscode.commands.executeCommand('r.interactive.restart', notebook.uri),
            );
            sinon.assert.calledOnce(interactiveErrors);
            assert.match(interactiveErrors.firstCall.args[0], /Reload VS Code/);
            assert.strictEqual(notebook.cellCount, oldCount);
            assert.strictEqual(notebook.metadata.rGeneration, original.generation);
            assert.ok(restartController.label.endsWith(' · idle'));
            assert.ok(original.rPid);
            process.kill(original.rPid, 0);
            executable?.restore();
            errors.resetHistory();
            // An explicit missing override must also leave the current R process alone.
            await vscode.workspace
                .getConfiguration('r')
                .update(
                    'interactive.nodePath',
                    path.join(root, 'missing-restart-node'),
                    vscode.ConfigurationTarget.Global,
                );
            const manager = interactiveManager() as unknown as {
                views: Map<string, { client: AgentClient }>;
                jdvAddress(view: { client: AgentClient }): Promise<string>;
            };
            const view = manager.views.get(`${original.id}:${original.generation}`);
            assert.ok(view);
            const listenerBeforePreflight = await manager.jdvAddress(view);
            await restartPhase('missing Node override', () =>
                vscode.commands.executeCommand('r.interactive.restart', notebook.uri),
            );
            assert.strictEqual(
                await manager.jdvAddress(view),
                listenerBeforePreflight,
                'Restart preflight must preserve the registered jdv listener',
            );
            sinon.assert.calledOnce(interactiveErrors);
            assert.match(interactiveErrors.firstCall.args[0], /r\.interactive\.nodePath/);
            assert.strictEqual(notebook.cellCount, oldCount);
            assert.strictEqual(notebook.metadata.rGeneration, original.generation);
            assert.ok(restartController.label.endsWith(' · idle'));
            process.kill(original.rPid, 0);
            await vscode.workspace
                .getConfiguration('r')
                .update('interactive.nodePath', '', vscode.ConfigurationTarget.Global);
            errors.resetHistory();
            // Losing tmux must not stop the live R process. This preflight uses the
            // current setting even though the saved session used detached launch.
            await vscode.workspace
                .getConfiguration('r')
                .update('interactive.supervision', 'tmux', vscode.ConfigurationTarget.Global);
            const previousPath = process.env.PATH;
            try {
                process.env.PATH = root;
                await restartPhase('missing tmux', () =>
                    vscode.commands.executeCommand('r.interactive.restart', notebook.uri),
                );
            } finally {
                process.env.PATH = previousPath;
            }
            sinon.assert.calledOnce(interactiveErrors);
            assert.match(
                interactiveErrors.firstCall.args[0],
                /Cannot find an executable tmux.*r\.interactive\.supervision/,
            );
            assert.strictEqual(notebook.cellCount, oldCount);
            assert.strictEqual(notebook.metadata.rGeneration, original.generation);
            assert.strictEqual(fs.readFileSync(launchFile, 'utf8'), savedLaunch);
            assert.ok(restartController.label.endsWith(' · idle'));
            process.kill(original.rPid, 0);
            errors.resetHistory();
            // A later supervisor failure must still retain the window and permit retry.
            const supervisorBin = path.join(root, 'failed-supervisor');
            fs.mkdirSync(supervisorBin);
            fs.writeFileSync(
                path.join(supervisorBin, 'tmux'),
                '#!/bin/sh\necho "test tmux launch failure" >&2\nexit 1\n',
                { mode: 0o700 },
            );
            try {
                process.env.PATH = `${supervisorBin}${path.delimiter}${previousPath ?? ''}`;
                await restartPhase('failed tmux launch', () =>
                    vscode.commands.executeCommand('r.interactive.restart', notebook.uri),
                );
            } finally {
                process.env.PATH = previousPath;
            }
            sinon.assert.calledOnce(interactiveErrors);
            assert.match(
                interactiveErrors.firstCall.args[0],
                /Could not start the tmux.*test tmux launch failure/s,
            );
            assert.ok(
                notebook.getCells().some((cell) => cell.metadata.rNoticeKind === 'restartFailed'),
            );
            assert.strictEqual(oldCell.document.uri.toString(), oldUri);
            assert.strictEqual(draft.getText(), 'unsent_draft <- 99');
            await vscode.workspace
                .getConfiguration('r')
                .update('interactive.supervision', 'detached', vscode.ConfigurationTarget.Global);
            const override = nodeOverride('custom Node for restart');
            await vscode.workspace
                .getConfiguration('r')
                .update(
                    'interactive.nodePath',
                    override.executable,
                    vscode.ConfigurationTarget.Global,
                );
            for (const [index, value] of [1.5, 24, 96].entries()) {
                await vscode.workspace
                    .getConfiguration('r')
                    .update(limitSettings[index], value, vscode.ConfigurationTarget.Global);
            }
            confirmation.resetHistory();
            errors.resetHistory();
            await restartPhase('coalesced restart', () =>
                Promise.all([
                    vscode.commands.executeCommand('r.interactive.restart', notebook.uri),
                    vscode.commands.executeCommand('r.interactive.restart', notebook.uri),
                ]),
            );
            sinon.assert.calledOnce(confirmation);
            sinon.assert.notCalled(interactiveErrors);
            sinon.assert.notCalled(kernels);
            assertNodeLaunched(override.log);
            assert.ok(sawRestarting);
            assert.strictEqual(vscode.workspace.notebookDocuments.length, windowCount);
            assert.strictEqual(notebook.cellCount, oldCount + 1);
            assert.strictEqual(
                notebook.cellAt(oldCell.index),
                oldCell,
                'Existing cells must keep their identity',
            );
            assert.strictEqual(oldCell.document.uri.toString(), oldUri);
            assert.ok(oldCell.document.getText().endsWith('# edited after execution'));
            assert.strictEqual(draft.getText(), 'unsent_draft <- 99');
            assert.ok(
                displays(oldCell).every(
                    (data) => data.archived === true && data.generation === original.generation,
                ),
            );
            const boundary = notebook
                .getCells()
                .find((cell) => cell.metadata.rNoticeKind === 'restarted');
            assert.ok(boundary && boundary.index > oldCell.index);
            assert.match(boundary.document.getText(), /Continue here in a fresh R process/);
            const config = JSON.parse(
                fs.readFileSync(path.join(root, original.id, 'config.json'), 'utf8'),
            ) as AgentConfig;
            assert.notStrictEqual(config.generation, original.generation);
            assert.strictEqual(notebook.metadata.rGeneration, config.generation);
            assert.deepStrictEqual(config.previousGenerations, [original.generation]);
            assert.notStrictEqual(config.library, path.join(root, 'library'));
            assert.notStrictEqual(config.resources, path.join(extensionRoot, 'R'));
            assert.strictEqual(config.maxOutputBytes, 1.5 * 1024 * 1024);
            assert.strictEqual(config.maxJournalBytes, 24 * 1024 * 1024);
            assert.strictEqual(config.maxAssetBytes, 96 * 1024 * 1024);
            assert.strictEqual(
                config.supervision,
                'detached',
                'Restart honors the repaired setting instead of the persisted tmux supervisor',
            );
            assert.ok(fs.existsSync(path.join(config.library!, 'sess')));
            const current = (): SessionManifest =>
                JSON.parse(
                    fs.readFileSync(path.join(root, original.id, 'manifest.json'), 'utf8'),
                ) as SessionManifest;
            client = new AgentClient(current());
            await client.connect({ claim: false });
            assert.notStrictEqual(current().rPid, original.rPid);
            assert.ok(restartController.description?.includes(`PID ${current().rPid ?? ''}`));
            assert.ok(restartController.label.endsWith(' · idle'));
            const afterCode =
                'stopifnot(!exists("before_restart")); after_restart <- 7; cat("fresh process")';
            await vscode.commands.executeCommand('r.runSelection', afterCode);
            await until(() =>
                notebook
                    .getCells()
                    .some(
                        (cell) =>
                            cell.document.getText() === afterCode &&
                            cell.executionSummary?.success === true,
                    ),
            );
            const index = notebook.cellCount;
            await vscode.commands.executeCommand('notebook.cell.execute', {
                ranges: [{ start: oldCell.index, end: oldCell.index + 1 }],
                document: notebook.uri,
            });
            await until(
                () =>
                    notebook.cellCount > index &&
                    notebook.cellAt(index).executionSummary?.success === true,
            );
            assert.notStrictEqual(
                notebook.cellAt(index).metadata.rExecutionId,
                oldId,
                'Reruns get fresh execution IDs',
            );
            assert.strictEqual(oldCell.document.uri.toString(), oldUri);
            assert.ok(
                (await client.snapshot()).executions.some((record) => record.code === afterCode),
            );
            // Source routing remains bound even when another window becomes active.
            await vscode.commands.executeCommand('r.interactive.open', manifests[0]);
            await vscode.window.showTextDocument(source, {
                viewColumn: vscode.ViewColumn.One,
                preserveFocus: false,
            });
            await until(() => vscode.window.activeTextEditor?.document === source);
            await vscode.commands.executeCommand('r.runSelection');
            await until(() =>
                notebook
                    .getCells()
                    .some(
                        (cell) =>
                            cell.document.getText() === source.getText().trim() &&
                            cell.executionSummary?.success === true,
                    ),
            );
            client.close();
            const replacement = nodeOverride('replacement Node for restart');
            await vscode.workspace
                .getConfiguration('r')
                .update(
                    'interactive.nodePath',
                    replacement.executable,
                    vscode.ConfigurationTarget.Global,
                );
            for (const [index, value] of [0.0625, 40, 96.5].entries()) {
                await vscode.workspace
                    .getConfiguration('r')
                    .update(limitSettings[index], value, vscode.ConfigurationTarget.Global);
            }
            await restartPhase('second restart', () =>
                vscode.commands.executeCommand('r.interactive.restart', notebook.uri),
            );
            assertNodeLaunched(replacement.log);
            const restartedConfig = JSON.parse(
                fs.readFileSync(path.join(root, original.id, 'config.json'), 'utf8'),
            ) as AgentConfig;
            assert.strictEqual(restartedConfig.maxOutputBytes, 65536);
            assert.strictEqual(restartedConfig.maxJournalBytes, 40 * 1024 * 1024);
            assert.strictEqual(restartedConfig.maxAssetBytes, 96.5 * 1024 * 1024);
            assert.strictEqual(vscode.workspace.notebookDocuments.length, windowCount);
            assert.strictEqual(
                notebook.getCells().filter((cell) => cell.metadata.rNoticeKind === 'restarted')
                    .length,
                2,
            );
            assert.strictEqual(draft.getText(), 'unsent_draft <- 99');
            client = new AgentClient(current());
            await client.connect({ claim: false });
            await vscode.commands.executeCommand('r.interactive.open', current());
            const finalCode = 'stopifnot(!exists("after_restart")); cat("third process")';
            await vscode.commands.executeCommand('r.runSelection', finalCode);
            await until(() =>
                notebook
                    .getCells()
                    .some(
                        (cell) =>
                            cell.document.getText() === finalCode &&
                            cell.executionSummary?.success === true,
                    ),
            );
            for (const format of ['rnb', 'ipynb', 'R', 'html']) {
                const destination = vscode.Uri.file(path.join(root, `restarted.${format}`));
                const save = sinon.stub(vscode.window, 'showSaveDialog').resolves(destination);
                const picker = sinon
                    .stub(vscode.window, 'showQuickPick')
                    .resolves({ label: format, format } as vscode.QuickPickItem);
                try {
                    await vscode.commands.executeCommand('r.interactive.export', notebook.uri);
                } finally {
                    save.restore();
                    picker.restore();
                }
                const content = fs.readFileSync(destination.fsPath, 'utf8');
                assert.ok(
                    content.includes('before_restart') &&
                        content.includes('after_restart') &&
                        content.includes('third process'),
                );
                assert.strictEqual((content.match(/R session restarted/g) ?? []).length, 2);
            }
            // Disconnect/reopen reconstructs all three generations from disk in this notebook.
            await vscode.commands.executeCommand('r.interactive.detach', notebook.uri);
            await vscode.commands.executeCommand('r.interactive.open', current());
            assert.strictEqual(vscode.workspace.notebookDocuments.length, windowCount);
            assert.strictEqual(
                notebook.getCells().filter((cell) => cell.metadata.rNoticeKind === 'restarted')
                    .length,
                2,
            );
            assert.ok(notebook.getCells().some((cell) => cell.metadata.rExecutionId === oldId));
            assert.ok(notebook.getCells().some((cell) => cell.document.getText() === finalCode));
            assert.strictEqual(draft.getText(), 'unsent_draft <- 99');
            await vscode.commands.executeCommand('r.interactive.clear', notebook.uri);
            assert.ok(!notebook.getCells().some((cell) => cell.metadata.rExecutionId === oldId));
            sinon.assert.notCalled(interactiveErrors);
        } finally {
            confirmation.restore();
            errors.restore();
            kernels.restore();
            change.dispose();
            executable?.restore();
            await vscode.workspace
                .getConfiguration('r')
                .update('interactive.supervision', supervision, vscode.ConfigurationTarget.Global);
            await vscode.workspace
                .getConfiguration('r')
                .update('interactive.nodePath', previousNode, vscode.ConfigurationTarget.Global);
            for (const [index, key] of limitSettings.entries()) {
                await vscode.workspace
                    .getConfiguration('r')
                    .update(key, previousLimits[index], vscode.ConfigurationTarget.Global);
            }
            if (!client?.connected) {
                client = new AgentClient(
                    JSON.parse(
                        fs.readFileSync(path.join(root, original.id, 'manifest.json'), 'utf8'),
                    ) as SessionManifest,
                );
                try {
                    await client.connect();
                } catch {
                    client.close();
                    client = undefined;
                }
            }
            if (client) {
                await claimControl(client, { force: true });
                await client.request('stop');
                let exited = false;
                const deadline = Date.now() + 10000;
                while (!exited && Date.now() < deadline) {
                    exited =
                        (await client.request<{ status: string }>('heartbeat')).status === 'exited';
                    if (!exited) {
                        await new Promise((resolve) => setTimeout(resolve, 50));
                    }
                }
                if (exited) {
                    await client.request('shutdown');
                }
                client.close();
            }
        }
    });
    suite('bulk session management', () => {
        const bulkResources = new TestResources(['client', 'detach'] as const);
        const bulk: SessionManifest[] = [];
        let other: AgentClient;
        let notebook: vscode.NotebookDocument;
        let windowCount: number;
        const start = async (): Promise<SessionManifest> => {
            const id = randomUUID();
            const config: AgentConfig = {
                id,
                generation: randomUUID(),
                label: `Bulk test ${bulk.length}`,
                directory: root,
                storage: path.join(root, id),
                library: path.join(root, 'library'),
                rPath: 'R',
                resources: path.join(extensionRoot, 'R'),
                provider: 'arf',
                arfPath: process.env.ARF_PATH ?? 'arf',
                supervision: 'detached',
                plotBackend: 'auto',
                historyLimit: 50,
                maxOutputBytes: 1048576,
                maxJournalBytes: 16777216,
            };
            const agent = new SessionAgent(config);
            agents.push(agent);
            const manifest = await agent.start();
            bulk.push(manifest);
            await until(() => manifest.status === 'idle');
            return manifest;
        };
        suiteSetup(async function () {
            // Four arf sessions start one after another; slow macOS runners can
            // need more than the 60 second default before the shared notebook runs.
            this.timeout(180000);
            // Do not depend on earlier lifecycle tests (including Unix-only restart) stopping R.
            await Promise.all(agents.map((agent) => agent.close()));
            for (let i = 0; i < 4; i++) {
                await start();
            }
            other = new AgentClient(bulk[2]);
            bulkResources.add('client', 'other-window client', () => other.close());
            await other.connect();
            await vscode.commands.executeCommand('r.interactive.open', bulk[0]);
            const opened = vscode.workspace.notebookDocuments.find(
                (doc) => doc.metadata.rSessionId === bulk[0].id,
            );
            assert.ok(opened);
            notebook = opened;
            bulkResources.add('detach', 'bulk notebook', () =>
                vscode.commands.executeCommand('r.interactive.detach', notebook.uri),
            );
            const edit = new vscode.WorkspaceEdit();
            edit.set(notebook.uri, [
                vscode.NotebookEdit.insertCells(0, [
                    new vscode.NotebookCellData(
                        vscode.NotebookCellKind.Code,
                        'bulk_retained <- 42; print(bulk_retained)',
                        'r',
                    ),
                ]),
            ]);
            await vscode.workspace.applyEdit(edit);
            await vscode.commands.executeCommand('notebook.cell.execute', {
                ranges: [{ start: 0, end: 1 }],
                document: notebook.uri,
            });
            await until(() => notebook.cellAt(0).executionSummary?.success === true);
            windowCount = vscode.workspace.notebookDocuments.length;
        });
        suiteTeardown(async () => {
            await bulkResources.dispose();
        });
        test('cancelling the multi-select picker or all-session confirmation leaves every session alive', async () => {
            const picker = sinon.stub(vscode.window, 'showQuickPick').resolves(undefined);
            const confirm = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
            try {
                await vscode.commands.executeCommand('r.interactive.stopSelected');
                assert.strictEqual(picker.firstCall.args[1]?.canPickMany, true);
                assert.strictEqual((await picker.firstCall.args[0]).length, 4);
                sinon.assert.notCalled(confirm);
                await vscode.commands.executeCommand('r.interactive.stopAll');
                sinon.assert.calledOnce(confirm);
                assert.match(confirm.firstCall.args[0], /Stop 4 R Interactive sessions/);
                const detail = confirm.firstCall.args[1].detail ?? '';
                for (const manifest of bulk) {
                    assert.ok(
                        detail.includes(`${manifest.label} — PID ${manifest.rPid ?? 'starting'}`),
                    );
                }
                assert.ok(bulk.every((manifest) => manifest.status === 'idle'));
                assert.strictEqual(vscode.workspace.notebookDocuments.length, windowCount);
            } finally {
                picker.restore();
                confirm.restore();
            }
        });
        test('tree multi-selection deduplicates targets, retains output, and never stops a replacement generation', async () => {
            const stale = { ...bulk[1], generation: randomUUID() };
            const confirm = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
            confirm.onFirstCall().resolves('Stop 2 Sessions' as unknown as vscode.MessageItem);
            const picker = sinon.stub(vscode.window, 'showQuickPick').resolves(undefined);
            try {
                await vscode.commands.executeCommand('r.interactive.stopSelected', bulk[0], [
                    bulk[0],
                    stale,
                    bulk[0],
                ]);
                sinon.assert.notCalled(picker);
                assert.strictEqual(bulk[0].status, 'exited');
                assert.strictEqual(bulk[1].status, 'idle');
                assert.strictEqual(bulk[2].status, 'idle');
                assert.match(confirm.lastCall.args[0], /Stopped 1 of 2.*1 could not be stopped/);
                await until(() =>
                    notebook.getCells().some((cell) => cell.metadata.rNoticeKind === 'stopped'),
                );
                assert.ok(
                    notebook
                        .cellAt(0)
                        .outputs.some((output) =>
                            output.items.some((item) =>
                                Buffer.from(item.data).toString().includes('42'),
                            ),
                        ),
                );
                assert.strictEqual(vscode.workspace.notebookDocuments.length, windowCount);
            } finally {
                confirm.restore();
                picker.restore();
            }
        });
        test('picker selection stops unopened sessions and reports other-window control without affecting unselected sessions', async () => {
            const picker = sinon
                .stub(vscode.window, 'showQuickPick')
                .resolves(
                    bulk
                        .slice(1, 3)
                        .map((manifest) => ({ label: manifest.label, manifest })) as never,
                );
            const confirm = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
            confirm.onFirstCall().resolves('Stop 2 Sessions' as unknown as vscode.MessageItem);
            try {
                await vscode.commands.executeCommand('r.interactive.stopSelected');
                const choices = (await picker.firstCall.args[0]) as (vscode.QuickPickItem & {
                    manifest: SessionManifest;
                })[];
                assert.deepStrictEqual(
                    new Set(choices.map((choice) => choice.manifest.id)),
                    new Set(bulk.slice(1).map((manifest) => manifest.id)),
                );
                assert.strictEqual(bulk[1].status, 'exited');
                assert.strictEqual(bulk[2].status, 'idle');
                assert.strictEqual(bulk[3].status, 'idle');
                assert.strictEqual(
                    (await other.request<{ control: boolean }>('heartbeat')).control,
                    true,
                );
                assert.match(confirm.lastCall.args[0], /Stopped 1 of 2.*1 could not be stopped/);
                const manager = interactiveManager() as InteractiveManager;
                assert.ok(
                    !manager.getChildren().some((manifest) => manifest.id === bulk[1].id),
                    'Stopped unopened sessions leave no dead tree link',
                );
                assert.ok(
                    manager.getChildren().some((manifest) => manifest.id === bulk[0].id),
                    'An open stopped transcript stays in the tree',
                );
                assert.strictEqual(vscode.workspace.notebookDocuments.length, windowCount);
            } finally {
                picker.restore();
                confirm.restore();
            }
        });
        test('Stop All captures its targets before confirmation, skips other windows, and stops the remaining sessions after control is released', async () => {
            const confirm = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
            confirm.onFirstCall().callsFake(async () => {
                await start(); // A new session created while the confirmation is open was not approved.
                return 'Stop 2 Sessions' as unknown as vscode.MessageItem;
            });
            const info = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
            try {
                await vscode.commands.executeCommand('r.interactive.stopAll');
                assert.strictEqual(bulk[2].status, 'idle');
                assert.strictEqual(bulk[3].status, 'exited');
                assert.strictEqual(bulk[4].status, 'idle');
                assert.match(confirm.lastCall.args[0], /Stopped 1 of 2/);
                await other.request('detach');
                other.close();
                confirm.resetBehavior();
                confirm.resolves('Stop 2 Sessions' as unknown as vscode.MessageItem);
                await vscode.commands.executeCommand('r.interactive.stopAll');
                assert.ok(bulk.every((manifest) => manifest.status === 'exited'));
                assert.match(info.lastCall.args[0], /Stopped 2 of 2/);
                const count = confirm.callCount;
                await vscode.commands.executeCommand('r.interactive.stopAll');
                assert.strictEqual(confirm.callCount, count);
                assert.match(info.lastCall.args[0], /No running R Interactive sessions/);
                assert.strictEqual(vscode.workspace.notebookDocuments.length, windowCount);
            } finally {
                confirm.restore();
                info.restore();
            }
        });
    });
    test('a stale saved URI cannot reconnect one session into another session window', async () => {
        const manager = interactiveManager() as InteractiveManager;
        const saved = (
            manager as unknown as {
                savedConnections: Map<string, { id: string; notebookUri?: string }>;
            }
        ).savedConnections;
        const temporary: { agent: SessionAgent; manifest: SessionManifest }[] = [];
        // This test has timed out on macOS without showing which step stalled.
        // The IDs are recorded before each agent starts, and the notebooks
        // once found, since the first one's metadata is reset later.
        const ids: string[] = [];
        const notebooks: vscode.NotebookDocument[] = [];
        const sessionState = () => ({
            sessions: ids.map((id) => ({
                id,
                status: temporary.find(({ manifest }) => manifest.id === id)?.manifest.status,
                notebooks: vscode.workspace.notebookDocuments
                    .filter((doc) => doc.metadata.rSessionId === id)
                    .map((doc) => doc.uri.toString()),
                saved: saved.get(id)?.notebookUri ?? null,
            })),
            foundNotebooks: notebooks.map((doc) => ({
                uri: doc.uri.toString(),
                session: (doc.metadata.rSessionId as string | undefined) ?? null,
            })),
            activeNotebook: vscode.window.activeNotebookEditor?.notebook.uri.toString() ?? null,
        });
        // The cleanup detaches the sessions, which deletes their saved URIs,
        // and closes their notebooks, so the state is also saved when the body
        // throws, before the cleanup. After a Mocha timeout, which does not
        // reject the pending step, only the state at the report is available.
        // The stages show where the test or its cleanup stopped.
        let stateAtFailure: ReturnType<typeof sessionState> | undefined;
        const diagnostics = new FailureDiagnostics('Stale saved URI', () => ({
            atFailure: stateAtFailure ?? null,
            atReport: sessionState(),
        }));
        testDiagnostics = diagnostics;
        // Teardown reports the latest stages once, so that a cleanup step that
        // stalls after an earlier rejection is still recorded.
        const step = <T>(name: string, operation: () => PromiseLike<T>) =>
            diagnostics.trace(name, operation, { reportOnReject: false });
        const before = snapshotTabs();
        try {
            for (let i = 0; i < 2; i++) {
                const id = randomUUID();
                ids.push(id);
                const agent = new SessionAgent({
                    id,
                    generation: randomUUID(),
                    label: `URI reuse ${i}`,
                    directory: root,
                    storage: path.join(root, id),
                    rPath: 'R',
                    library: path.join(root, 'library'),
                    resources: path.join(extensionRoot, 'R'),
                    provider: 'arf',
                    arfPath: process.env.ARF_PATH ?? 'arf',
                    supervision: 'test',
                    plotBackend: 'standard',
                    historyLimit: 50,
                    maxOutputBytes: 1048576,
                    maxJournalBytes: 16777216,
                });
                const manifest = await step(`session ${i}: agent start`, () => agent.start());
                temporary.push({ agent, manifest });
                await step(`session ${i}: open`, () => manager.open(manifest));
            }
            const [first, second] = temporary.map(({ manifest }) =>
                vscode.workspace.notebookDocuments.find(
                    (doc) => doc.metadata.rSessionId === manifest.id,
                ),
            );
            assert.ok(first && second);
            notebooks.push(first, second);
            await step('detach first session', () =>
                vscode.commands.executeCommand('r.interactive.detach', first.uri),
            );
            const reset = new vscode.WorkspaceEdit();
            reset.set(first.uri, [vscode.NotebookEdit.updateNotebookMetadata({})]);
            await step('reset first notebook metadata', () => vscode.workspace.applyEdit(reset));
            saved.set(temporary[0].manifest.id, {
                id: temporary[0].manifest.id,
                notebookUri: second.uri.toString(),
            });
            await step('reopen first session', () => manager.open(temporary[0].manifest));
            assert.strictEqual(second.metadata.rSessionId, temporary[1].manifest.id);
            const reopened = vscode.workspace.notebookDocuments.find(
                (doc) => doc.metadata.rSessionId === temporary[0].manifest.id,
            );
            assert.ok(reopened && reopened !== second);
            assert.notStrictEqual(
                saved.get(temporary[0].manifest.id)?.notebookUri,
                saved.get(temporary[1].manifest.id)?.notebookUri,
            );
        } catch (error) {
            try {
                stateAtFailure = sessionState();
            } catch {
                // The diagnostics must not replace the failure.
            }
            throw error;
        } finally {
            for (const [i, { agent, manifest }] of temporary.entries()) {
                await step(`cleanup ${i}: detach`, () =>
                    vscode.commands.executeCommand('r.interactive.detach', manifest),
                );
                await step(`cleanup ${i}: agent close`, () => agent.close());
            }
            await step('cleanup: close tabs', () =>
                vscode.window.tabGroups.close(tabsOpenedSince(before), true),
            );
        }
    });
    test('exports portable notebook output without transient connection URLs', () => {
        const cell = new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'plot(1:3)', 'r');
        cell.executionSummary = { executionOrder: 1, success: true };
        cell.outputs = [
            new vscode.NotebookCellOutput([
                vscode.NotebookCellOutputItem.json(
                    {
                        kind: 'plot',
                        svg: 'plot.svg',
                        svgData: 'c3Zn',
                        url: 'http://localhost:1234/private-token/plot.svg',
                    },
                    DISPLAY_MIME,
                ),
                vscode.NotebookCellOutputItem.text('<svg/>', 'image/svg+xml'),
            ]),
            new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.stdout('hello')]),
        ];
        const data = new vscode.NotebookData([cell]);
        const serializer = new InteractiveSerializer();
        const saved = serializer.serializeNotebook(data);
        const restored = serializer.deserializeNotebook(saved);
        const custom = restored.cells[0].outputs?.[0].items.find(
            (item) => item.mime === DISPLAY_MIME,
        );
        assert.ok(custom);
        const output = JSON.parse(Buffer.from(custom.data).toString()) as Record<string, unknown>;
        assert.strictEqual(output.url, undefined);
        assert.strictEqual(output.svgData, 'c3Zn');
        assert.strictEqual(output.connected, false);
        const ipynb = JSON.parse(Buffer.from(serializer.exportIpynb(data)).toString()) as {
            nbformat: number;
            cells: {
                outputs: { output_type: string; data?: Record<string, unknown>; text?: string }[];
            }[];
        };
        assert.strictEqual(ipynb.nbformat, 4);
        assert.strictEqual(ipynb.cells[0].outputs[0].data?.['image/svg+xml'], '<svg/>');
        assert.strictEqual(ipynb.cells[0].outputs[1].output_type, 'stream');
        assert.strictEqual(ipynb.cells[0].outputs[1].text, 'hello');
        assert.ok(!JSON.stringify(ipynb).includes('private-token'));
    });
});

async function stopLanguageClient(client: LanguageClient): Promise<void> {
    try {
        // The integration suite stops many R servers together. Allow busy CI
        // runners more than the client's default two seconds to drain work.
        await client.stop(10000);
    } catch (error) {
        // R's language server can close on shutdown before the client's exit
        // notification is written (EPIPE), or, as seen on Windows, before its
        // shutdown response arrives. The client has already completed cleanup.
        // Match by code: the extension bundles its own vscode-languageclient,
        // so its ResponseError is not an instance of the class imported here.
        if (
            client.state === State.Stopped &&
            error instanceof Error &&
            'code' in error &&
            (error.code === ErrorCodes.PendingResponseRejected || error.code === 'EPIPE')
        ) {
            return;
        }
        throw error;
    }
}

suite('Interactive language client cleanup', () => {
    test('waits for a slow shutdown and accepts the server closing before the exit notification', async () => {
        const connections: Array<{ dispose(): void }> = [];
        let serverSocket: net.Socket | undefined;
        const server = net.createServer((socket) => {
            serverSocket = socket;
            const connection = createMessageConnection(
                new StreamMessageReader(socket),
                new StreamMessageWriter(socket),
            );
            connections.push(connection);
            connection.onRequest('initialize', () => ({ capabilities: {} }));
            connection.onRequest('shutdown', async () => {
                await new Promise((resolve) => setTimeout(resolve, 2500));
                return null;
            });
            connection.listen();
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const socket = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
        const ended = new Promise<void>((resolve) => socket.once('end', resolve));
        const writer = new StreamMessageWriter(socket);
        const write = writer.write.bind(writer);
        let exitErrorCode: string | undefined;
        // Force the same ordering that macOS can produce during R shutdown.
        writer.write = async (message) => {
            const isExit = 'method' in message && message.method === 'exit';
            if (isExit) {
                serverSocket!.end();
                await ended;
            }
            try {
                return await write(message);
            } catch (error) {
                if (isExit) {
                    exitErrorCode = (error as NodeJS.ErrnoException).code;
                }
                throw error;
            }
        };
        const channel = vscode.window.createOutputChannel('Test language client cleanup', {
            log: true,
        });
        const client = new LanguageClient(
            'cleanup-test',
            'Cleanup test',
            () =>
                Promise.resolve({
                    reader: new StreamMessageReader(socket),
                    writer,
                }),
            { documentSelector: [], outputChannel: channel },
        );
        try {
            await client.start();
            await stopLanguageClient(client);
            assert.strictEqual(client.state, State.Stopped);
            assert.strictEqual(exitErrorCode, 'EPIPE');
        } finally {
            writer.dispose();
            socket.destroy();
            connections.forEach((connection) => connection.dispose());
            await new Promise<void>((resolve) => server.close(() => resolve()));
            channel.dispose();
        }
    });

    test('accepts the server closing before it answers shutdown', async () => {
        const connections: Array<{ dispose(): void }> = [];
        const server = net.createServer((socket) => {
            const connection = createMessageConnection(
                new StreamMessageReader(socket),
                new StreamMessageWriter(socket),
            );
            connections.push(connection);
            connection.onRequest('initialize', () => ({ capabilities: {} }));
            // Close without replying, leaving the client's shutdown request pending.
            connection.onRequest('shutdown', () => {
                socket.destroy();
                return new Promise<never>(() => undefined);
            });
            connection.listen();
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const socket = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
        const channel = vscode.window.createOutputChannel('Test language client cleanup', {
            log: true,
        });
        const client = new LanguageClient(
            'cleanup-test',
            'Cleanup test',
            () =>
                Promise.resolve({
                    reader: new StreamMessageReader(socket),
                    writer: new StreamMessageWriter(socket),
                }),
            { documentSelector: [], outputChannel: channel },
        );
        try {
            await client.start();
            await stopLanguageClient(client);
            assert.strictEqual(client.state, State.Stopped);
        } finally {
            socket.destroy();
            connections.forEach((connection) => connection.dispose());
            await new Promise<void>((resolve) => server.close(() => resolve()));
            channel.dispose();
        }
    });

    test('accepts a pending shutdown rejected by the extension bundle', async () => {
        // The extension bundles vscode-languageclient, so its clients reject with
        // a ResponseError class that is distinct from the one this test imports.
        class BundledResponseError extends Error {
            constructor(
                readonly code: number,
                message: string,
            ) {
                super(message);
            }
        }
        const client = {
            state: State.Stopped,
            stop: () =>
                Promise.reject(
                    new BundledResponseError(
                        ErrorCodes.PendingResponseRejected,
                        'Pending response rejected since connection got disposed',
                    ),
                ),
        } as unknown as LanguageClient;
        await stopLanguageClient(client);
    });

    test('does not suppress unrelated shutdown failures or an unstopped client', async () => {
        const error = Object.assign(new Error('Socket shutdown failed'), { code: 'EPIPE' });
        const pending = new ResponseError(
            ErrorCodes.PendingResponseRejected,
            'Pending response rejected since connection got disposed',
        );
        for (const [state, failure] of [
            [State.Running, error],
            [State.Running, pending],
            [State.Stopped, new Error('Unexpected shutdown failure')],
            [State.Stopped, new Error('Stopping the server timed out')],
        ] as const) {
            const client = {
                state,
                stop: () => Promise.reject(failure),
            } as unknown as LanguageClient;
            await assert.rejects(stopLanguageClient(client), (thrown) => thrown === failure);
        }
    });
});
