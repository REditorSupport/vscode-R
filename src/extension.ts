'use strict';

// interfaces, functions, etc. provided by vscode
import { WebRSessionFiles } from './webr/sessionFiles';
import * as vscode from 'vscode';
import * as os from 'os';
import path = require('path');

// functions etc. implemented in this extension
import * as preview from './preview';
import * as rGitignore from './rGitignore';
import * as lintrConfig from './lintrConfig';
import * as cppProperties from './cppProperties';
import * as rTerminal from './rTerminal';
import * as session from './session';
import * as util from './util';
import * as rstudioapi from './rstudioapi';
import * as rmarkdown from './rmarkdown';
import * as workspaceViewer from './workspaceViewer';
import * as apiImplementation from './apiImplementation';
import * as rHelp from './helpViewer';
import * as completions from './completions';
import { SessionSignatureHelpProvider } from './signatureHelp';
import * as plotViewer from './plotViewer';
import { PlotManager } from './plotViewer/types';
import { LanguageService } from './languageService';
import { RTaskProvider } from './tasks';
import { showRDebuggerCompatibilityWarningOnce } from './rDebuggerCompatibility';
import { InteractiveManager } from './interactive/manager';
import {
    initializeHtmlWidgetViewers,
    restoreHtmlViewer,
    runHtmlViewerCommand,
    shutdownHtmlWidgetViewers,
} from './webViewer';

// global objects used in other files
export const homeExtDir = (): string => util.getDir(path.join(os.homedir(), '.vscode-R'));
// TODO(4.0): Migrate remaining extension temporary state out of ~/.vscode-R/tmp.
export const tmpDir = (): string => util.getDir(path.join(homeExtDir(), 'tmp'));
export let rWorkspace: workspaceViewer.WorkspaceDataProvider | undefined = undefined;
export let globalRHelp: rHelp.RHelp | undefined = undefined;
export let extensionContext: vscode.ExtensionContext;
export let enableSessionWatcher: boolean | undefined = undefined;
export let globalPlotManager: PlotManager | undefined = undefined;
export let rmdPreviewManager: rmarkdown.RMarkdownPreviewManager | undefined = undefined;
export let rmdKnitManager: rmarkdown.RMarkdownKnitManager | undefined = undefined;
export let sessionStatusBarItem: vscode.StatusBarItem | undefined = undefined;
let languageService: LanguageService | undefined;

// Called (once) when the extension is activated
export async function activate(
    context: vscode.ExtensionContext,
): Promise<apiImplementation.RExtensionImplementation> {
    const rDebugger = vscode.extensions.getExtension('RDebugger.r-debugger');
    if (rDebugger) {
        void showRDebuggerCompatibilityWarningOnce(
            context.globalState,
            rDebugger.packageJSON,
            (message) => vscode.window.showWarningMessage(message),
        );
    }

    if (vscode.extensions.getExtension('mikhail-arkhipov.r')) {
        void vscode.window.showInformationMessage(
            'The R Tools (Mikhail-Arkhipov.r) extension is enabled and will have conflicts with vscode-R. To use vscode-R, please disable or uninstall the extension.',
        );
        void vscode.commands.executeCommand('workbench.extensions.search', '@installed R Tools');
    }

    // create a new instance of RExtensionImplementation
    // is used to export an interface to the help panel
    // this export is used e.g. by vscode-r-debugger to show the help panel from within debug sessions
    const rExtension = new apiImplementation.RExtensionImplementation();
    rExtension.session = {
        getConnectionInfo: session.getConnectionInfo,
        prepareAttachment: session.prepareAttachment,
        activate: session.activateSessionById,
        onDidChangeSessionConnection: session.onDidChangeSessionConnection,
        getSessionReference: session.getSessionReference,
        registerTerminalIntegration: session.registerTerminalIntegration,
    };

    // assign extension context to global variable
    extensionContext = context;
    initializeHtmlWidgetViewers(context, {
        resolveSession: (source) => session.getViewerSessionContext(source.sessionId, source)!,
        getActiveSessionId: () => session.activeSession?.sessionId,
    });

    // assign session watcher setting to global variable
    enableSessionWatcher = util.config().get<boolean>('sessionWatcher') ?? false;
    rmdPreviewManager = new rmarkdown.RMarkdownPreviewManager();
    rmdKnitManager = new rmarkdown.RMarkdownKnitManager();

    // register commands specified in package.json
    const commands = {
        // create R terminal
        'r.createRTerm': rTerminal.createRTerm,

        // run code from editor in terminal
        'r.nrow': () => rTerminal.runSelectionOrWord(['nrow']),
        'r.length': () => rTerminal.runSelectionOrWord(['length']),
        'r.head': () => rTerminal.runSelectionOrWord(['head']),
        'r.thead': () => rTerminal.runSelectionOrWord(['t', 'head']),
        'r.names': () => rTerminal.runSelectionOrWord(['names']),
        'r.view': () => rTerminal.runSelectionOrWord(['View']),
        'r.runSource': () => rTerminal.runSource(false),
        'r.runSelection': (code?: string) =>
            code ? rTerminal.runTextInTerm(code) : rTerminal.runSelection(),
        'r.runFromLineToEnd': rTerminal.runFromLineToEnd,
        'r.runFromBeginningToLine': rTerminal.runFromBeginningToLine,
        'r.runSelectionRetainCursor': rTerminal.runSelectionRetainCursor,
        'r.runCommandWithSelectionOrWord': rTerminal.runCommandWithSelectionOrWord,
        'r.runCommandWithEditorPath': rTerminal.runCommandWithEditorPath,
        'r.runCommand': rTerminal.runCommand,
        'r.runSourcewithEcho': rmarkdown.runSourceWithEcho,

        // chunk related
        'r.selectCurrentChunk': rmarkdown.selectCurrentChunk,
        'r.runCurrentChunk': rmarkdown.runCurrentChunk,
        'r.runCurrentChunkAndMove': rmarkdown.runCurrentChunkAndMove,
        'r.runPreviousChunk': rmarkdown.runPreviousChunk,
        'r.runNextChunk': rmarkdown.runNextChunk,
        'r.runAboveChunks': rmarkdown.runAboveChunks,
        'r.runCurrentAndBelowChunks': rmarkdown.runCurrentAndBelowChunks,
        'r.runBelowChunks': rmarkdown.runBelowChunks,
        'r.runAllChunks': rmarkdown.runAllChunks,
        'r.goToPreviousChunk': rmarkdown.goToPreviousChunk,
        'r.goToNextChunk': rmarkdown.goToNextChunk,
        'r.runChunks': rTerminal.runChunksInTerm,

        // rmd related
        'r.knitRmd': () => {
            void rmdKnitManager?.knitRmd(false, undefined);
        },
        'r.knitRmdToPdf': () => {
            void rmdKnitManager?.knitRmd(false, 'pdf_document');
        },
        'r.knitRmdToHtml': () => {
            void rmdKnitManager?.knitRmd(false, 'html_document');
        },
        'r.knitRmdToAll': () => {
            void rmdKnitManager?.knitRmd(false, 'all');
        },

        'r.rmarkdown.newDraft': () => rmarkdown.newDraft(),
        'r.rmarkdown.setKnitDirectory': () => rmdKnitManager?.setKnitDir(),
        'r.rmarkdown.showPreviewToSide': () =>
            rmdPreviewManager?.previewRmd(vscode.ViewColumn.Beside),
        'r.rmarkdown.showPreview': (uri: vscode.Uri) =>
            rmdPreviewManager?.previewRmd(vscode.ViewColumn.Active, uri),
        'r.rmarkdown.preview.refresh': () => rmdPreviewManager?.updatePreview(),
        'r.rmarkdown.preview.openExternal': () => void rmdPreviewManager?.openExternalBrowser(),
        'r.rmarkdown.preview.showSource': () => rmdPreviewManager?.showSource(),
        'r.rmarkdown.preview.toggleStyle': () => rmdPreviewManager?.toggleTheme(),
        'r.rmarkdown.preview.enableAutoRefresh': () => rmdPreviewManager?.enableAutoRefresh(),
        'r.rmarkdown.preview.disableAutoRefresh': () => rmdPreviewManager?.disableAutoRefresh(),

        // file creation (under file submenu)
        'r.rmarkdown.newFileDraft': () => rmarkdown.newDraft(),
        'r.newFileDocument': () =>
            vscode.workspace
                .openTextDocument({ language: 'r' })
                .then((v) => vscode.window.showTextDocument(v)),

        // editor independent commands
        'r.createGitignore': rGitignore.createGitignore,
        'r.createLintrConfig': lintrConfig.createLintrConfig,
        'r.generateCCppProperties': cppProperties.generateCppProperties,
        'r.loadAll': () => rTerminal.runTextInTerm('devtools::load_all()'),

        // environment independent commands. this is a workaround for using the Tasks API: https://github.com/microsoft/vscode/issues/40758
        'r.build': () =>
            vscode.commands.executeCommand('workbench.action.tasks.runTask', 'R: Build'),
        'r.buildBinary': () =>
            vscode.commands.executeCommand('workbench.action.tasks.runTask', 'R: Build Binary'),
        'r.check': () =>
            vscode.commands.executeCommand('workbench.action.tasks.runTask', 'R: Check'),
        'r.document': () =>
            vscode.commands.executeCommand('workbench.action.tasks.runTask', 'R: Document'),
        'r.install': () =>
            vscode.commands.executeCommand('workbench.action.tasks.runTask', 'R: Install'),
        'r.test': () => vscode.commands.executeCommand('workbench.action.tasks.runTask', 'R: Test'),

        // interaction with R sessions
        'r.previewDataframe': preview.previewDataframe,
        'r.previewEnvironment': preview.previewEnvironment,
        'r.activateRSession': session.activateRSession,
        'r.connectToSession': session.connectToSession,
        'r.launchAddinPicker': rstudioapi.launchAddinPicker,

        // workspace viewer
        'r.workspaceViewer.refreshEntry': session.updateWorkspace,
        'r.workspaceViewer.view': (node: workspaceViewer.GlobalEnvItem) =>
            node && workspaceViewer.viewItem(node),
        'r.workspaceViewer.remove': (node: workspaceViewer.GlobalEnvItem) =>
            node?.label && workspaceViewer.removeItem(node),
        'r.workspaceViewer.clear': workspaceViewer.clearWorkspace,
        'r.workspaceViewer.load': workspaceViewer.loadWorkspace,
        'r.workspaceViewer.save': workspaceViewer.saveWorkspace,

        // browser controls
        'r.browser.refresh': session.refreshBrowser,
        'r.browser.openExternal': session.openExternalBrowser,
        'r.webview.find': () =>
            vscode.commands.executeCommand('editor.action.webvieweditor.showFind'),
        'r.htmlViewer.restore': restoreHtmlViewer,
        'r.htmlViewer.back': () => runHtmlViewerCommand('back'),
        'r.htmlViewer.forward': () => runHtmlViewerCommand('forward'),
        'r.htmlViewer.remove': () => runHtmlViewerCommand('remove'),
        'r.htmlViewer.info': () => runHtmlViewerCommand('info'),

        // (help related commands are registered in rHelp.initializeHelp)
    };
    for (const [key, value] of Object.entries(commands)) {
        context.subscriptions.push(vscode.commands.registerCommand(key, value));
    }

    // keep track of terminals
    context.subscriptions.push(vscode.window.onDidCloseTerminal(rTerminal.deleteTerminal));
    context.subscriptions.push(
        vscode.window.onDidOpenTerminal((terminal) => {
            void session.updateTerminalDiscovery(terminal).catch((error) => {
                console.warn('[session discovery] Failed to update terminal discovery file', error);
            });
        }),
    );
    context.subscriptions.push(
        vscode.window.onDidChangeActiveTerminal(session.switchSessionByTerminal),
    );

    // start language service
    if (util.config().get<boolean>('lsp.enabled')) {
        const lsp = vscode.extensions.getExtension('reditorsupport.r-lsp');
        if (lsp) {
            void vscode.window.showInformationMessage(
                'The R language server extension has been integrated into vscode-R. You need to disable or uninstall REditorSupport.r-lsp and reload window to use the new version.',
            );
            void vscode.commands.executeCommand('workbench.extensions.search', '@installed r-lsp');
        } else {
            languageService = new LanguageService();
            context.subscriptions.push(languageService);
        }
    }

    // register on-enter rule for roxygen comments
    const wordPattern = /(-?\d*\.\d\w*)|([^`~!@$^&*()=+[{\]}\\|;:'",<>/\s]+)/g;
    context.subscriptions.push(
        vscode.languages.setLanguageConfiguration('r', {
            onEnterRules: [
                {
                    // Automatically continue roxygen comments: #'
                    action: { indentAction: vscode.IndentAction.None, appendText: "#' " },
                    beforeText: /^\s*#'\s*[^\s]/, // matches a non-empty roxygen line
                },
                {
                    // Automatically continue roxygen comments: #'
                    action: { indentAction: vscode.IndentAction.None, appendText: "#' " },
                    beforeText: /^\s*#'/, // matches any roxygen comment line, even an empty one
                    previousLineText: /^\s*([^#\s].*|#[^'\s].*|#'\s*[^\s].*|)$/, // matches everything but an empty roxygen line
                },
            ],
            wordPattern,
        }),
    );

    // register terminal-provider
    context.subscriptions.push(
        vscode.window.registerTerminalProfileProvider('r.terminal-profile', {
            async provideTerminalProfile() {
                return {
                    options: await rTerminal.makeTerminalOptions(),
                };
            },
        }),
    );

    // initialize plot manager
    globalPlotManager = await plotViewer.initializePlotManager();

    // initialize the package/help related functions
    globalRHelp = await rHelp.initializeHelp(context, rExtension);
    const sessionFiles = new WebRSessionFiles(context.workspaceState);
    context.subscriptions.push(new InteractiveManager(context, sessionFiles), sessionFiles);

    // register codelens and completion providers for r markdown and r files
    const codeLensProvider = new rmarkdown.RMarkdownCodeLensProvider();
    context.subscriptions.push(
        codeLensProvider,
        vscode.languages.registerCodeLensProvider(['r', 'rmd'], codeLensProvider),
    );
    context.subscriptions.push(
        vscode.languages.registerCompletionItemProvider(
            'rmd',
            new rmarkdown.RMarkdownCompletionItemProvider(),
            ' ',
            ',',
        ),
    );
    context.subscriptions.push(
        vscode.languages.registerFoldingRangeProvider('r', new rmarkdown.RChunkFoldingProvider()),
    );

    // register (session) hover and completion providers
    context.subscriptions.push(
        vscode.languages.registerHoverProvider(['r', 'rmd'], new completions.HoverProvider()),
    );
    context.subscriptions.push(
        vscode.languages.registerHoverProvider(
            ['r', 'rmd'],
            new completions.HelpLinkHoverProvider(),
        ),
    );
    context.subscriptions.push(
        vscode.languages.registerCompletionItemProvider(
            ['r', 'rmd'],
            new completions.StaticCompletionItemProvider(),
            '@',
        ),
    );

    // register task provider
    const taskProvider = new RTaskProvider();
    context.subscriptions.push(vscode.tasks.registerTaskProvider(taskProvider.type, taskProvider));

    // deploy session watcher (if configured by user)
    if (enableSessionWatcher) {
        console.info('Initialize session watcher');
        session.deploySessionWatcher(context.extensionPath);
        // create status bar item that contains info about the session watcher
        console.info('Create sessionStatusBarItem');
        sessionStatusBarItem = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Right,
            1000,
        );
        sessionStatusBarItem.command = 'r.activateRSession';
        session.resetStatusBar();
        sessionStatusBarItem.show();
        context.subscriptions.push(sessionStatusBarItem);

        // track active text editor
        rstudioapi.trackLastActiveTextEditor(vscode.window.activeTextEditor);
        context.subscriptions.push(
            vscode.window.onDidChangeActiveTextEditor(rstudioapi.trackLastActiveTextEditor),
        );

        // register the R Workspace tree view
        // creates a custom context value for the workspace view
        // only shows view when session watcher is enabled
        rWorkspace = new workspaceViewer.WorkspaceDataProvider();
    }

    const liveTriggerCharacters = ['', '[', '(', ',', '$', '@', '"', "'"];
    context.subscriptions.push(
        vscode.languages.registerCompletionItemProvider(
            ['r', 'rmd'],
            new completions.LiveCompletionItemProvider(),
            ...liveTriggerCharacters,
        ),
    );
    // Lower selector priority lets languageserver retain source-local definitions
    // and package documentation. Fall back to the owning session's live functions.
    context.subscriptions.push(
        vscode.languages.registerSignatureHelpProvider(
            '*',
            new SessionSignatureHelpProvider(),
            '(',
            ',',
        ),
    );

    void vscode.commands.executeCommand(
        'setContext',
        'r.WorkspaceViewer:show',
        enableSessionWatcher,
    );

    return rExtension;
}

export function ensureWorkspaceViewer(): void {
    rWorkspace ??= new workspaceViewer.WorkspaceDataProvider();
}

export async function deactivate(): Promise<void> {
    // Keep the extension host alive through the language servers' shutdown timeout.
    const stoppingServers = languageService?.dispose();
    try {
        await Promise.all([
            shutdownHtmlWidgetViewers(true),
            (globalPlotManager as plotViewer.CommonPlotManager)?.dispose(),
        ]);
        await session.shutdownSessionWatcher();
    } finally {
        await stoppingServers;
        languageService = undefined;
    }
}
