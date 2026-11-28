const vscode = require('vscode');

function assert(condition, message) {
    if (!condition) {throw new Error(message);}
}

async function until(check, message) {
    const start = Date.now();
    while (Date.now() - start < 180000) {
        const value = await check();
        if (value) {return value;}
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error(message);
}

// No local paths or platform-specific process APIs are available in a web
// extension host. The provider also exercises read/write to a virtual repository.
function testFiles() {
    const encoder = new TextEncoder();
    const files = new Map([
        ['/call.R', encoder.encode('result <- double_it(12)\n')],
        ['/helper.R', encoder.encode('helper <- function(x) x + 2\n')],
        ['/data.csv', encoder.encode('value\n3\n4\n')],
    ]);
    const changed = new vscode.EventEmitter();
    const provider = vscode.workspace.registerFileSystemProvider('r-webr-test', {
        onDidChangeFile: changed.event,
        watch: () => new vscode.Disposable(() => {}),
        stat: uri => ({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: files.get(uri.path)?.length ?? 0 }),
        readDirectory: () => [],
        createDirectory() {},
        delete(uri) { files.delete(uri.path); },
        rename() { throw vscode.FileSystemError.NoPermissions(); },
        readFile(uri) {
            const contents = files.get(uri.path);
            if (!contents) {throw vscode.FileSystemError.FileNotFound(uri);}
            return contents;
        },
        writeFile(uri, bytes) {
            files.set(uri.path, bytes);
            changed.fire([{type: vscode.FileChangeType.Changed, uri}]);
        },
    }, { isCaseSensitive: true });
    return {
        uri: name => vscode.Uri.from({scheme:'r-webr-test',path:'/'+name}),
        dispose() { provider.dispose(); changed.dispose(); },
    };
}

async function editor(text, language = 'r') {
    const document = await vscode.workspace.openTextDocument({language, content: text});
    return vscode.window.showTextDocument(document);
}

const command = (id, ...args) => vscode.commands.executeCommand(id, ...args);
const items = cell => cell.outputs.flatMap(out => out.items);
const stdout = cell => items(cell).filter(i => i.mime.endsWith('.stdout')).map(i => new TextDecoder().decode(i.data)).join('');

async function editorRunCommands(notebook) {
    const source = await editor('left <- 10L\nmiddle <- left + 1L\nright <- middle + 1L\nrows_for_test\n');
    const declared = vscode.extensions.getExtension('REditorSupport.r').packageJSON.contributes.commands;
    const run = async (id, ...args) => {
        const descriptor = declared.find(c => c.command === id);
        assert(descriptor && !descriptor.enablement?.includes('!r.webExtension'), id + ' is disabled in web VS Code.');
        const index = notebook.cellCount;
        await vscode.window.showTextDocument(source.document, source.viewColumn, false);
        await command(id, ...args);
        await until(() => typeof notebook.cellAt(index)?.executionSummary?.success === 'boolean',
            id + ' did not finish.');
        const cell = notebook.cellAt(index);
        assert(cell.executionSummary.success, id + ' failed: ' +
            items(cell).map(i => new TextDecoder().decode(i.data)).join(' '));
        return cell;
    };
    source.selection = new vscode.Selection(1, 8, 1, 11);
    let cell = await run('r.runFromBeginningToLine');
    assert(cell.document.getText() === 'left <- 10L\nmiddle <- left + 1L', 'Run from beginning should include the entire end line.');
    await command('r.runCommand', 'rows_for_test <- data.frame(a = 1:7, b = 11:17)');
    cell = await run('r.runFromLineToEnd');
    assert(cell.document.getText() === 'middle <- left + 1L\nright <- middle + 1L\nrows_for_test\n', 'Run to end should start at column zero of the selected line.');
    source.selection = new vscode.Selection(3, 4, 3, 4);
    for (const [id, expression] of [
        ['r.nrow','nrow(rows_for_test)'], ['r.length','length(rows_for_test)'],
        ['r.names','names(rows_for_test)'], ['r.head','head(rows_for_test)'],
        ['r.thead','t(head(rows_for_test))'], ['r.view','View(rows_for_test)'],
    ]) {
        cell = await run(id);
        assert(cell.document.getText() === expression, id + ' used the wrong word.');
        if (id === 'r.nrow') {assert(stdout(cell).includes('7'), 'Expected seven rows.');}
        if (id === 'r.length') {assert(stdout(cell).includes('2'), 'Expected two columns.');}
        if (id === 'r.names') {assert(stdout(cell).includes('"b"'), 'Expected the column names.');}
        if (id === 'r.view') {
            const preview = items(cell).find(x => x.mime === 'application/vnd.vscode-r.display+json');
            assert(preview && JSON.parse(new TextDecoder().decode(preview.data)).kind === 'table',
                'View should publish a rich table from the selected object.');
        }
    }
    source.selection = new vscode.Selection(3, 0, 3, 13);
    cell = await run('r.runCommandWithSelectionOrWord', 'c(nrow($$), length($$))');
    assert(cell.document.getText() === 'c(nrow(rows_for_test), length(rows_for_test))' &&
        stdout(cell).includes('7 2'), 'The template should substitute every placeholder.');
}

async function notebookLanguagePolicy(source, files) {
    const settings = vscode.workspace.getConfiguration('r');
    const previousRuntime = settings.inspect('lsp.runtime')?.globalValue;
    const previousEnabled = settings.inspect('lsp.enabled')?.globalValue;
    const global = vscode.ConfigurationTarget.Global;
    const hasSymbol = async (document, name) => {
        const symbols = await command('vscode.executeDocumentSymbolProvider', document.uri);
        return symbols?.some(symbol => symbol.name === name);
    };
    const definitions = async (document, line) =>
        (await command('vscode.executeDefinitionProvider', document.uri, new vscode.Position(line, 3))) ?? [];

    async function openNotebook(unique) {
        // VS Code's document selectors see the same path for both virtual repositories.
        const uri = files.uri('analysis[1].rnb').with({ authority: unique });
        const cell = value => ({ kind: vscode.NotebookCellKind.Code, language: 'r', value, outputs: [] });
        const transcript = {
            version: 1,
            metadata: {},
            cells: [
                cell(`session_fn <- function(x) x\n${unique} <- function(x) x + 1`),
                cell('session_fn(42)\nonly_in_b(0)\ntriple_it(3)'),
            ],
        };
        await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(JSON.stringify(transcript)));
        const notebook = await vscode.workspace.openNotebookDocument(uri);
        await vscode.window.showNotebookDocument(notebook);
        return notebook;
    }

    try {
        await settings.update('lsp.runtime', 'native', global);
        const a = await openNotebook('only_in_a');
        const b = await openNotebook('only_in_b');
        for (const book of [a, b]) {
            const declaration = book.cellAt(0).document;
            const call = book.cellAt(1).document;
            await until(async () => {
                const results = await definitions(call, 0);
                return results.length === 1 &&
                    (results[0].uri ?? results[0].targetUri).toString() === declaration.uri.toString();
            }, 'Definition did not resolve within ' + book.uri.toString());
        }
        assert(!(await hasSymbol(source, 'triple_it')), 'An ordinary browser source received webR under native mode.');
        assert((await definitions(a.cellAt(1).document, 1)).length === 0, 'Another notebook supplied a local definition.');

        await settings.update('lsp.runtime', 'auto', global);
        await until(() => hasSymbol(source, 'triple_it'), 'Ordinary source language features did not resume.');
        assert((await definitions(a.cellAt(1).document, 2)).length === 0, 'A standalone source supplied a notebook definition.');

        await settings.update('lsp.enabled', false, global);
        await until(async () => !(await hasSymbol(a.cellAt(0).document, 'session_fn')) &&
            !(await hasSymbol(source, 'triple_it')), 'Disabling the language service left providers registered.');
    } finally {
        await settings.update('lsp.runtime', previousRuntime, global);
        await settings.update('lsp.enabled', previousEnabled, global);
    }
}

async function notebookPackageCompletion() {
    // This document and the execution notebook use distinct language workers.
    // All three completion checks come from normal VS Code commands, including
    // while another cell blocks the execution worker.
    const text = 'probe_ready <- TRUE\ndata.table::fr\nlibrary(data.t)\nsetDTthre';
    const probes = [
        {line:1, column:'data.table::fr'.length, label:'fread'},
        {line:2, column:'library(data.t'.length, label:'data.table'},
        {line:3, column:'setDTthre'.length, label:'setDTthreads'},
    ];
    const labels = async (document, context) => {
        const result = await command('vscode.executeCompletionItemProvider', document.uri, new vscode.Position(context.line,context.column));
        return result?.items.map(item => typeof item.label === 'string' ? item.label : item.label.label) ?? [];
    };
    const available = async doc => Promise.all(probes.map(async item => (await labels(doc,item)).includes(item.label)));
    const scope = async (doc, expected) => {
        await until(async () => {
            const outline = await command('vscode.executeDocumentSymbolProvider', doc.uri);
            if (!outline?.some(symbol=>symbol.name==='probe_ready')) {return false;}
            const actual = await available(doc);
            return actual.every((value,index) => value === expected[index]);
        }, 'Incorrect package completions for '+doc.uri.toString()+', expected '+expected.join('/'));
    };
    async function notebook() {
        await command('r.interactive.new');
        const book = vscode.window.activeNotebookEditor?.notebook;
        assert(book?.notebookType === 'r-interactive','No active webR notebook');
        const change = new vscode.WorkspaceEdit();
        change.set(book.uri,[vscode.NotebookEdit.insertCells(0,[
            new vscode.NotebookCellData(vscode.NotebookCellKind.Code,text,'r'),
        ])]);
        assert(await vscode.workspace.applyEdit(change),'Could not add completion probe to notebook');
        return book;
    }
    const a = await notebook();
    const input = a.cellAt(0).document;
    await scope(input, [false,false,false]);
    await command('r.runCommand','install.packages("data.table")');
    await scope(input, [true,true,false]);
    // Use a computed package name. Static parsing of this cell alone cannot
    // infer which package was put on the evaluation session's search path.
    await command('r.runCommand','pkg <- paste("data", "table", sep="."); library(pkg, character.only=TRUE)');
    await scope(input,[true,true,true]);
    await command('r.runCommand', 'detach(paste0("package:", pkg), character.only=TRUE)');
    await scope(input,[true,true,false]);
    await command('r.runCommand','library(pkg, character.only=TRUE)');
    await scope(input,[true,true,true]);

    const b = await notebook();
    await scope(b.cellAt(0).document,[false,false,false]);
    const project = (await editor(text)).document;
    await scope(project,[false,false,false]);

    await vscode.window.showNotebookDocument(a);
    if (globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined') {
        const index = a.cellCount;
        const busy = command('r.runCommand','cat("busy\\n"); repeat { Sys.sleep(0.05) }');
        try {
            await until(()=>a.cellCount>index && stdout(a.cellAt(index)).includes('busy'),'Calculation did not start');
            const response = await Promise.race([
                available(input),
                new Promise((_,reject)=>setTimeout(()=>reject(new Error('Completion waited on the execution worker')),8000)),
            ]);
            assert(response.every(Boolean),'Lost runtime package completions during calculation.');
        } finally {
            await command('r.interactive.interrupt');
            await busy;
        }
    }
    await command('r.interactive.restart');
    await scope(input,[false,false,false]);
    console.log('Verified session-installed packages, attached exports, isolation and restart in browser completion.');
}

async function sessionFiles() {
    async function newNotebook() {
        await command('r.interactive.new');
        const doc = vscode.window.activeNotebookEditor?.notebook;
        assert(doc?.notebookType === 'r-interactive','Expected an active webR notebook.');
        return doc;
    }
    async function open(path) {
        await command('r.interactive.openSessionFile',path);
        const document = vscode.window.activeTextEditor?.document;
        assert(document?.uri.scheme === 'vscode-r-webr','Expected a real webR session document.');
        return document;
    }
    async function replace(document, contents) {
        const change = new vscode.WorkspaceEdit();
        change.replace(document.uri,new vscode.Range(document.positionAt(0),document.positionAt(document.getText().length)),contents);
        assert(await vscode.workspace.applyEdit(change) && await document.save(),'Could not save to the live webR filesystem.');
    }
    const a = await newNotebook();
    const script = '/home/web_user/working file.R';
    await command('r.runCommand',[
        'stopifnot(getwd() == "/workspace", path.expand("~") == "/home/web_user")',
        'writeLines("owner <- 3L", "/home/web_user/working file.R")',
        'writeLines("session text","/tmp/results.txt")',
        'writeLines("in workspace","/workspace/results.txt")',
    ].join('\n'));
    const fileA = await open(script);
    assert(fileA.getText().trim() === 'owner <- 3L','Incorrect file from the first webR worker.');
    await replace(fileA,'owner <- 12L\n');
    await command('r.runCommand','cat(readLines("/home/web_user/working file.R"))');
    assert(stdout(a.cellAt(a.cellCount-1)).includes('owner <- 12L'),'R did not see the saved VS Code edit.');
    const tmp = await open('/tmp/results.txt');
    assert(tmp.getText().trim()==='session text','Opening a /tmp file changed the backend.');
    const cwd = await open('/workspace/results.txt');
    assert(cwd.getText().trim()==='in workspace','Opening a /workspace file changed the backend.');
    await vscode.window.showNotebookDocument(a);
    await command('r.runCommand','file.edit("/tmp/edit-new.R")');
    await until(()=>vscode.window.activeTextEditor?.document.uri.scheme === 'vscode-r-webr'
        && vscode.window.activeTextEditor.document.uri.path.endsWith('/tmp/edit-new.R'), 'file.edit did not open the session file.');
    const edited = vscode.window.activeTextEditor.document;
    await replace(edited,'via_editor <- 20L\n');
    await command('r.runCommand','source("/tmp/edit-new.R"); via_editor');
    assert(stdout(a.cellAt(a.cellCount-1)).includes('20'), 'R did not see the new file created via file.edit().');
    await command('r.runCommand','?stats::lm');
    await until(async () => {
        const help = vscode.window.activeTextEditor?.document;
        if (help?.uri.scheme !== 'vscode-r-webr' || !help.uri.path.endsWith('.txt') || !help.getText().includes('Fitting Linear Models')) {return false;}
        const stat = await vscode.workspace.fs.stat(help.uri);
        return (stat.permissions & vscode.FilePermission.Readonly) !== 0;
    },'The help pager did not open a read-only webR session document.');
    await vscode.window.showNotebookDocument(a);
    await command('r.runCommand','install.packages("data.table")');
    const qualified = 'data.table::fr';
    await vscode.window.showTextDocument(fileA);
    await replace(fileA,qualified+'\n');
    const hasFread = async (document, line = 0) => {
        const r = await command('vscode.executeCompletionItemProvider',document.uri,new vscode.Position(line,qualified.length));
        return r?.items.some(item=>(typeof item.label==='string'?item.label:item.label.label)==='fread');
    };
    await until(()=>hasFread(fileA),'Session file did not use its notebook’s package context.');

    const b = await newNotebook();
    await command('r.runCommand','writeLines(c("probe_in_b <- TRUE", "data.table::fr"),"/home/web_user/working file.R")');
    const fileB = await open(script);
    assert(fileB.uri.toString() !== fileA.uri.toString(),'Two notebooks shared a session file identity.');
    await until(async()=>{
        const res=await command('vscode.executeDocumentSymbolProvider',fileB.uri);
        return res?.some(symbol => symbol.name === 'probe_in_b');
    },'The second session file did not get a language service.');
    assert(!(await hasFread(fileB,1)),'The second worker received the first worker’s package completions.');

    await vscode.window.showTextDocument(fileA);
    await replace(fileA,'owner <- 21L\ncat(owner * 2)\n');
    const count=b.cellCount;
    await command('r.runSource');
    assert(b.cellCount===count && stdout(a.cellAt(a.cellCount-1)).includes('42'),'Run Source submitted the old file to the most recent notebook.');
    await vscode.window.showNotebookDocument(a);
    await command('r.interactive.restart');
    let rejected=false;
    try { await vscode.workspace.fs.readFile(fileA.uri); } catch { rejected=true; }
    assert(rejected,'Retired session file URI stayed readable.');
    rejected=false;
    try {
        await vscode.window.showTextDocument(fileA);
        await command('r.runSelectionRetainCursor');
    } catch { rejected=true; }
    assert(rejected && b.cellCount===count,'A stale file ran in another R session.');
    console.log('Verified live webR files, editing, package-aware language features and generation-safe execution.');
}

exports.run = async () => {
    const files = testFiles();
    try {
        const first = (await editor('double_it <- function(x) x * 2\n')).document;
        const other = await vscode.workspace.openTextDocument(files.uri('call.R'));
        await vscode.window.showTextDocument(other);
        await until(async () => {
            const defs = await command('vscode.executeDefinitionProvider', other.uri, new vscode.Position(0,14));
            return defs?.some(location => (location.uri ?? location.targetUri).toString() === first.uri.toString()
                && (location.range ?? location.targetSelectionRange).start.line === 0);
        }, 'Definition did not resolve across the virtual and unsaved documents.');

        const settings = vscode.workspace.getConfiguration('r');
        const previousDiagnostics = settings.inspect('lsp.diagnostics')?.globalValue;
        try {
            const broken = (await editor('value <- )\n')).document;
            const hasSyntaxError = () => vscode.languages.getDiagnostics(broken.uri)
                .some(diagnostic => diagnostic.source === 'R' && diagnostic.severity === vscode.DiagnosticSeverity.Error);
            await settings.update('lsp.diagnostics', true, vscode.ConfigurationTarget.Global);
            await until(hasSyntaxError, 'The browser language server did not report the syntax error.');
            await settings.update('lsp.diagnostics', false, vscode.ConfigurationTarget.Global);
            await until(() => !hasSyntaxError(), 'Disabling diagnostics did not clear the open document.');
            await settings.update('lsp.diagnostics', true, vscode.ConfigurationTarget.Global);
            await until(hasSyntaxError, 'Enabling diagnostics did not recheck the open document.');
        } finally {
            await settings.update('lsp.diagnostics', previousDiagnostics, vscode.ConfigurationTarget.Global);
        }

        await vscode.window.showTextDocument(first);
        const edit = new vscode.WorkspaceEdit();
        edit.replace(first.uri, new vscode.Range(0,0,0,9),'triple_it');
        assert(await vscode.workspace.applyEdit(edit), 'Could not edit R document.');
        await until(async () => {
            const symbols = await command('vscode.executeDocumentSymbolProvider', first.uri);
            return symbols?.some(symbol => symbol.name === 'triple_it') && !symbols.some(symbol=>symbol.name==='double_it');
        }, 'Outline did not reflect the edit.');
        await command('r.runSource');
        const notebook = vscode.workspace.notebookDocuments.find(doc => doc.notebookType === 'r-interactive');
        assert(notebook?.cellCount === 1,'Run Source did not submit a cell.');

        const second = await editor('triple_it(21)\nplot(1:3)\n');
        second.selection = new vscode.Selection(new vscode.Position(0,0),second.document.positionAt(second.document.getText().length));
        await command('r.runSelectionRetainCursor');
        assert(notebook.cellCount === 2 && stdout(notebook.cellAt(1)).includes('42'), 'Run Selection did not reuse the R session.');
        assert(items(notebook.cellAt(1)).some(item => item.mime === 'image/png' && item.data[0] === 137 && item.data[1] === 80), 'Missing PNG output.');

        await command('r.webR.importFiles', [files.uri('helper.R'), files.uri('data.csv')]);
        await editor('```{r}\nsource("helper.R")\nanswer <- helper(sum(read.csv("data.csv")$value))\nwriteLines(as.character(answer), "out.txt")\nanswer\n```\n','rmd');
        await command('r.runCurrentChunk');
        assert(stdout(notebook.cellAt(2)).includes('9'), 'Imports or Run Current Chunk failed.');
        await command('r.webR.exportFile','out.txt',files.uri('result.txt'));
        assert(new TextDecoder().decode(await vscode.workspace.fs.readFile(files.uri('result.txt'))).trim()==='9','Incorrect exported result.');

        if (globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined') {
            await vscode.window.showNotebookDocument(notebook);
            const index = notebook.cellCount;
            const batch = new vscode.WorkspaceEdit();
            batch.set(notebook.uri, [vscode.NotebookEdit.insertCells(index, [
                new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'cat("running\\n"); repeat { Sys.sleep(0.05) }', 'r'),
                new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'answer <- 0', 'r'),
            ])]);
            assert(await vscode.workspace.applyEdit(batch), 'Could not insert the interrupt test cells.');
            const calculating = command('notebook.cell.execute', {
                ranges: [{start: index, end: index + 2}], document: notebook.uri,
            });
            try {
                await until(() => stdout(notebook.cellAt(index)).includes('running'), 'The long calculation did not start.');
                const outline = await command('vscode.executeDocumentSymbolProvider', first.uri);
                assert(outline?.some(symbol => symbol.name === 'triple_it'), 'Language features unavailable while running R.');
            } finally {
                await command('r.interactive.interrupt');
            }
            await calculating;
            await command('r.runCommand','answer');
            assert(stdout(notebook.cellAt(index + 2)).includes('9'), 'Interrupt lost the environment or ran the next cell.');
            assert(!notebook.cellAt(index + 1).executionSummary?.executionOrder, 'The interrupted batch started a later cell.');
        }
        const packageCell = notebook.cellCount;
        await command('r.runCommand', [
            'install.packages("ggplot2")',
            'library(ggplot2)',
            'ggplot(mtcars, aes(wt, mpg)) + geom_point()',
        ].join('\n'));
        assert(items(notebook.cellAt(packageCell)).some(item => item.mime === 'image/png' && item.data.length > 100),
            'Installing ggplot2 in a fresh browser session did not produce a plot.');

        const rich = cell => items(cell)
            .filter(item => item.mime === 'application/vnd.vscode-r.display+json')
            .map(item => JSON.parse(new TextDecoder().decode(item.data)));
        await command('r.runCommand', 'obj <- list(nest=list(text="hello", rows=mtcars)); View(mtcars, "webR cars"); View(obj, "webR list"); mtcars; obj');
        const previews = rich(notebook.cellAt(notebook.cellCount - 1));
        assert(previews.map(p => p.kind).join(',') === 'table,list', 'Bare objects must render inline, while View() opens standalone panels.');
        assert(previews[0].rows.length === 20 && previews[0].sourceRows === 32 &&
            previews[1].children[0].has_children, 'Expected a paged table and an expandable list.');
        await until(() => {
            const titles = vscode.window.tabGroups.all.flatMap(group => group.tabs.map(tab => tab.label));
            return titles.includes('webR cars') && titles.includes('webR list');
        }, 'Expected View() to open both titled webR panels.');

        await command('r.runCommand', [
            'install.packages(c("plotly", "gapminder"))',
            'library(plotly); library(gapminder)',
            'p <- gapminder |> filter(year == 1977) |> ggplot(aes(gdpPercap, lifeExp, size=pop, color=continent)) + geom_point() + theme_bw()',
            'ggplotly(p)',
        ].join('\n'));
        const widget = rich(notebook.cellAt(notebook.cellCount - 1)).find(p => p.kind === 'htmlText');
        assert(widget?.text.includes('html-widget') && widget.text.includes('plotly'), 'A live Plotly widget should retain its JavaScript and data.');

        await editorRunCommands(notebook);

        const savedUri = files.uri('transcript.rnb');
        const snapshot = new TextEncoder().encode(JSON.stringify({version:1,metadata:{},cells:[]}));
        await vscode.workspace.fs.writeFile(savedUri,snapshot);
        const saved = await vscode.workspace.openNotebookDocument(savedUri);
        await vscode.window.showNotebookDocument(saved);
        await command('r.runCommand','held_value <- 17; held_value');
        assert(stdout(saved.cellAt(0)).includes('17'), 'Saved notebook computation failed.');
        assert(await saved.save(),'Saving the .rnb transcript failed.');
        await command('workbench.action.closeActiveEditor');
        await until(() => !vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
            tab.input instanceof vscode.TabInputNotebook && tab.input.uri.toString() === savedUri.toString())), 'The saved notebook tab did not close.');
        const reopened = await vscode.workspace.openNotebookDocument(savedUri);
        await vscode.window.showNotebookDocument(reopened);
        assert(stdout(reopened.cellAt(0)).includes('17'), 'Saved notebook lost its transcript.');
        await command('r.runCommand','exists("held_value", inherits = FALSE)');
        assert(stdout(reopened.cellAt(1)).includes('FALSE'), 'Reopening retained stale R state.');
        await notebookLanguagePolicy(first, files);
        await notebookPackageCompletion();
        await sessionFiles();
        console.log('Verified webR language features, R Interactive execution, files, and transcript reopening.');
    } finally {
        await command('r.interactive.stopAll');
        files.dispose();
    }
};
