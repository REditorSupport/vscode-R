const vscode = require('vscode');

// An ordinary ZIP with a version-one manifest and files/tools/fit.R.
const fixture = 'UEsDBBQAAAAIAC+TfV05wx6vDgAAAAwAAAANAAAAbWFuaWZlc3QuanNvbqtWSssvyk0sUbIyrAUAUEsDBBQAAAAIAC+TfV2ZvLXxDwAAAA0AAAARAAAAZmlsZXMvdG9vbHMvZml0LlIrS8wpTVWw0VUwMfDhAgBQSwECFAMUAAAACAAvk31dOcMerw4AAAAMAAAADQAAAAAAAAAAAAAAgAEAAAAAbWFuaWZlc3QuanNvblBLAQIUAxQAAAAIAC+TfV2ZvLXxDwAAAA0AAAARAAAAAAAAAAAAAACAATkAAABmaWxlcy90b29scy9maXQuUlBLBQYAAAAAAgACAHoAAAB3AAAAAAA=';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const fs = vscode.workspace.fs;
const command = (id, ...args) => vscode.commands.executeCommand(id, ...args);

function assert(value, message) {
    if (!value) {throw new Error(message);}
}

async function until(check, message) {
    const end = Date.now() + 100000;
    do {
        const result = await check();
        if (result) {return result;}
        await new Promise(done => setTimeout(done, 100));
    } while (Date.now() < end);
    throw new Error(message);
}

function cellOutput(cell) {
    return cell.outputs.flatMap(output => output.items).map(item => decoder.decode(item.data)).join(' ');
}

async function addRoot(root, name) {
    await new Promise((resolve, reject) => {
        const listener = vscode.workspace.onDidChangeWorkspaceFolders(event => {
            if (event.added.some(folder => folder.uri.toString() === root.toString())) {
                listener.dispose();
                resolve();
            }
        });
        const index = vscode.workspace.workspaceFolders?.length ?? 0;
        if (!vscode.workspace.updateWorkspaceFolders(index, 0, {uri:root, name})) {
            listener.dispose();
            reject(new Error('Could not attach workspace folder ' + name));
        }
    });
}

// Use a saved multi-root workspace so the test extension remains active when
// opening a second project. A fresh profile can also attach a previously known
// root this way by selecting its original .webrproj through the command.
async function addProject(source) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(source.toString())));
    const id = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    const filename = source.path.split('/').at(-1);
    const stem = filename.slice(0, -'.webrproj'.length);
    const root = vscode.Uri.from({scheme: 'vscode-r-project', authority: filename, path: '/' + id + '/' + stem});
    await addRoot(root, stem);
    await command('r.webR.openProject', source);
    const notebook = vscode.window.activeNotebookEditor?.notebook;
    assert(notebook?.notebookType === 'r-interactive', 'Opening the bundle did not start its Interactive notebook.');
    const uri = name => vscode.Uri.joinPath(root, name);
    const doc = await vscode.workspace.openTextDocument(uri('tools/fit.R'));
    await vscode.window.showTextDocument(doc);
    const run = async (code, success = true) => {
        const position = notebook.cellCount;
        await command('r.runCommand', code);
        const cell = await until(() => notebook.cellCount > position &&
            typeof notebook.cellAt(position).executionSummary?.success === 'boolean' && notebook.cellAt(position),
            'The project cell did not complete: ' + code);
        const text = cellOutput(cell);
        assert(cell.executionSummary.success === success, 'Unexpected cell outcome for ' + code + ': ' + text);
        return text;
    };
    return {uri, doc, run, notebook};
}

// Older notebooks store a table preview as a base64-encoded display and a
// duplicate text fallback. Open it through the project filesystem in a browser.
async function checkSavedViewer(project) {
    const uri = project.uri('saved-viewer.rnb');
    const encode = text => btoa(String.fromCharCode(...encoder.encode(text)));
    const display = {kind:'table', columns:[{field:'city', headerName:'City'}],
        rows:[{city:'München'}], printedText:'München'};
    const items = [
        {mime:'application/vnd.vscode-r.display+json', data:encode(JSON.stringify(display))},
        {mime:'text/plain', data:encode(display.printedText)},
    ];
    const cells = [{kind:vscode.NotebookCellKind.Code, value:'cities', language:'r',
        metadata:{}, outputs:[{items}]}];
    await fs.writeFile(uri, encoder.encode(JSON.stringify({version:1,metadata:{},cells})));
    const notebook = await vscode.workspace.openNotebookDocument(uri);
    const restored = notebook.cellAt(0).outputs.flatMap(output => output.items);
    const html = restored.find(item => item.mime === 'text/html');
    assert(html && decoder.decode(html.data).includes('München'), 'Lost the saved UTF-8 table preview.');
    assert(restored.filter(item => item.mime === 'text/plain').length === 1,
        'Expected a single fallback for the migrated viewer.');
}

async function activeCell(project, expression, action) {
    const index = project.notebook.cellCount;
    const running = project.run(expression, false);
    // Surface a premature failure even if the cell never reached its marker.
    await Promise.race([running, until(() => project.notebook.cellCount > index &&
        cellOutput(project.notebook.cellAt(index)).includes('running'), 'R did not reach its marker.')]);
    try {await action();}
    finally {await running;}
}

exports.run = async () => {
    // Files selected outside trusted folders prompt for project trust. Exercise
    // the normal trusted-folder entry point in a private test directory.
    const id = crypto.randomUUID();
    const folder = vscode.Uri.from({scheme:'vscode-userdata', path:'/User/webr-project-test-' + id});
    await fs.createDirectory(folder);
    const index = vscode.workspace.workspaceFolders?.length ?? 0;
    await addRoot(folder, 'project-bundles');
    const copy = vscode.Uri.joinPath(folder, 'copy');
    await fs.createDirectory(copy);
    // The status indicator shows the same filename for both roots; every file
    // operation, execution request and language service must still use its own project.
    const filename = 'Analysis #1.webrproj';
    const first = vscode.Uri.joinPath(folder, filename);
    const second = vscode.Uri.joinPath(copy, filename);
    const recovery = first.with({path: first.path + '.txt'});
    const original = Uint8Array.from(atob(fixture), char => char.charCodeAt(0));
    const settings = vscode.workspace.getConfiguration('r');
    const previousRuntime = settings.inspect('lsp.runtime')?.globalValue;
    try {
        await settings.update('lsp.runtime','native',vscode.ConfigurationTarget.Global);
        await fs.writeFile(first, original);
        const a = await addProject(first);
        await checkSavedViewer(a);
        assert(a.doc.getText().trim() === 'value <- 40L', 'The bundle did not supply the project script.');
        const edit = new vscode.WorkspaceEdit();
        edit.replace(a.doc.uri, new vscode.Range(a.doc.positionAt(0), a.doc.positionAt(a.doc.getText().length)), 'value <- 42L\n');
        assert(await vscode.workspace.applyEdit(edit) && await a.doc.save(), 'Could not save in the project workspace.');

        const out = await a.run('stopifnot(getwd() == "/project"); source("tools/fit.R"); session_marker <- TRUE; writeLines(as.character(value), "result.txt"); cat(value)');
        assert(out.includes('42') && decoder.decode(await fs.readFile(a.uri('result.txt'))).trim() === '42',
            'Explorer and R did not share project files.');
        await a.run('writeLines("saved", "before-error.txt"); stop("deliberate test error")', false);
        assert(decoder.decode(await fs.readFile(a.uri('before-error.txt'))).trim() === 'saved', 'A failed cell lost its completed write.');
        if (globalThis.crossOriginIsolated) {
            await activeCell(a, 'writeLines("saved", "before-interrupt.txt"); cat("running\\n"); repeat {Sys.sleep(0.05)}',
                () => command('r.interactive.interrupt'));
            assert(decoder.decode(await fs.readFile(a.uri('before-interrupt.txt'))).trim() === 'saved', 'Interrupt lost a completed R write.');
        }

        // Save the same path from Explorer while the R cell is running.
        await activeCell(a, 'cat("running\\n"); Sys.sleep(1.5); writeLines("R copy", "same.txt")',
            () => fs.writeFile(a.uri('same.txt'), encoder.encode('editor copy\n')));
        assert(decoder.decode(await fs.readFile(a.uri('same.txt'))).trim() === 'editor copy', 'R replaced the competing editor save.');
        await command('r.webR.exportFile', 'same.txt', recovery);
        assert(decoder.decode(await fs.readFile(recovery)).trim() === 'R copy', 'R-side conflict recovery lost the unpublished data.');
        await a.run('writeLines("editor copy", "same.txt")');

        // Pass only the archive bytes to a fresh project and worker.
        await fs.writeFile(second, await fs.readFile(first));
        const b = await addProject(second);
        assert(b.doc.getText().trim() === 'value <- 42L', 'Reopening the archive lost the editor save.');
        // Bound source files use their own worker even under a native setting.
        const call = b.uri('caller.R');
        await fs.writeFile(call, encoder.encode('value + 1L\n'));
        await vscode.workspace.openTextDocument(call);
        await until(async () => {
            const locations = await command('vscode.executeDefinitionProvider',call,new vscode.Position(0,2));
            return locations?.length === 1 && (locations[0].uri ?? locations[0].targetUri).toString() === b.doc.uri.toString();
        }, 'Go to Definition did not stay inside the owning project.');
        const fresh = await b.run('stopifnot(!exists("session_marker"), getwd() == "/project"); source("tools/fit.R"); cat(value, readLines("result.txt"), readLines("before-error.txt"))');
        assert(fresh.includes('42 42 saved'), 'The new worker read old project files: ' + fresh);

        await vscode.window.showTextDocument(a.doc);
        assert((await a.run('cat(exists("session_marker"))')).includes('TRUE'), 'The source routed to a different project notebook.');
        await fs.writeFile(a.uri('nested.txt'), encoder.encode('data from A'));
        await vscode.window.showTextDocument(b.doc);
        await command('r.webR.importFiles', [a.uri('nested.txt')]);
        const imported = vscode.workspace.asRelativePath(a.uri('nested.txt'));
        assert(decoder.decode(await fs.readFile(b.uri(imported))) === 'data from A', 'The project import lost its relative path.');

        await fs.writeFile(second, original);
        let conflict;
        try {await fs.writeFile(b.uri('conflict.txt'), encoder.encode('do not overwrite'));}
        catch (error) {conflict = error;}
        assert(conflict instanceof Error && /changed outside/.test(conflict.message), 'An external replacement must reject the stale writer.');
        const kept = await fs.readFile(second);
        assert(kept.length === original.length && kept.every((v, i) => v === original[i]), 'The conflicting bundle was overwritten.');
        console.log('Verified shared browser projects, interrupt/error saves, concurrent edits, recovery, portable reopen and separate workers.');
    } finally {
        await settings.update('lsp.runtime',previousRuntime,vscode.ConfigurationTarget.Global);
        await command('r.interactive.stopAll');
        const count = (vscode.workspace.workspaceFolders?.length ?? 0) - index;
        if (count > 0) {vscode.workspace.updateWorkspaceFolders(index, count);}
        await fs.delete(folder,{recursive:true}).then(undefined,()=>{});
    }
};
