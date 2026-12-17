import * as assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { decodeProject, encodeProject } from '../../webr/projectArchive';
import {
    registerWebRProjects,
    webRProjectAddress,
    webRProjectKey,
    webRProjectRoot,
    type WebRProjectVolume,
} from '../../webr/projectWorkspace';

suite('webR project workspace opener', () => {
    const sandbox = sinon.createSandbox();
    let directory: string;
    let saved: Map<string, unknown>;
    let registration: vscode.Disposable;
    let files: vscode.FileSystemProvider;
    let open: (file: vscode.Uri) => Promise<void>;
    let create: () => Promise<void>;
    let openFolder: sinon.SinonStub;
    let openVolume: sinon.SinonStub;
    let start: sinon.SinonStub;
    let trust: sinon.SinonStub;

    setup(async () => {
        directory = await mkdtemp(path.join(os.tmpdir(), 'webR project #'));
        const disposable = new vscode.Disposable(() => {});
        trust = sandbox.stub(vscode.window, 'showWarningMessage');
        trust.resolves('Trust Project and Open');
        sandbox.stub(vscode.window, 'registerCustomEditorProvider').returns(disposable);
        sandbox.stub(vscode.window, 'registerTerminalProfileProvider').returns(disposable);
        const fsRegistration = sandbox
            .stub(vscode.workspace, 'registerFileSystemProvider')
            .returns(disposable);
        const commands = sandbox.stub(vscode.commands, 'registerCommand').returns(disposable);
        openFolder = sandbox
            .stub(vscode.commands, 'executeCommand')
            .resolves()
            .withArgs('vscode.openFolder');
        saved = new Map<string, unknown>();
        const state = {
            get: (key: string) => saved.get(key),
            update: (key: string, v: unknown) => {
                saved.set(key, v);
                return Promise.resolve();
            },
        } as unknown as vscode.Memento;
        openVolume = sandbox.stub().resolves({
            readDirectory: () => Promise.resolve([['fit.R', vscode.FileType.File]]),
        } as Partial<WebRProjectVolume>);
        start = sandbox.stub().resolves();
        registration = registerWebRProjects(
            {
                globalState: state,
                workspaceState: state,
                globalStorageUri: vscode.Uri.file(path.join(directory, 'storage')),
            } as vscode.ExtensionContext,
            {
                accepts: (uri) => uri.scheme === 'file',
                open: openVolume,
                start,
                terminalSession: () => undefined,
            },
        );
        files = fsRegistration.firstCall.args[1];
        open = commands.getCalls().find((call) => call.args[0] === 'r.webR.openProject')!.args[1];
        create = commands.getCalls().find((call) => call.args[0] === 'r.webR.newProject')!.args[1];
    });
    teardown(async () => {
        registration?.dispose();
        sandbox.restore();
        await rm(directory, { recursive: true, force: true });
    });

    test('an openable project is located after a window change without launching R for a filesystem request', async () => {
        const source = vscode.Uri.file(path.join(directory, 'Analysis #1.webrproj'));
        await writeFile(
            source.fsPath,
            await encodeProject(new Map([['fit.R', new Uint8Array([42])]])),
        );
        await open(source);
        const root = await webRProjectRoot(source);
        sinon.assert.calledOnce(openFolder);
        const [command, descriptor, options] = openFolder.firstCall.args as [
            string,
            vscode.Uri,
            unknown,
        ];
        assert.equal(command, 'vscode.openFolder');
        assert.deepEqual(options, { forceReuseWindow: true });
        assert.ok(descriptor.fsPath.endsWith('.code-workspace'));
        const layout = JSON.parse(await readFile(descriptor.fsPath, 'utf8')) as {
            folders: { uri: string }[];
            settings: Record<string, string>;
        };
        assert.equal(layout.folders.length, 1);
        assert.equal(vscode.Uri.parse(layout.folders[0].uri).toString(), root.toString());
        assert.equal(vscode.Uri.parse(layout.folders[0].uri).authority, 'Analysis #1.webrproj');
        assert.deepEqual(layout.settings, {
            'terminal.integrated.defaultProfile.linux': 'webR Project Terminal',
            'terminal.integrated.defaultProfile.osx': 'webR Project Terminal',
            'terminal.integrated.defaultProfile.windows': 'webR Project Terminal',
        });
        layout.settings['terminal.integrated.defaultProfile.osx'] = 'zsh';
        await writeFile(descriptor.fsPath, JSON.stringify(layout));
        await open(source);
        assert.deepEqual(JSON.parse(await readFile(descriptor.fsPath, 'utf8')), layout);
        sinon.assert.notCalled(openVolume);
        assert.deepEqual(await files.readDirectory(root), [['fit.R', vscode.FileType.File]]);
        sinon.assert.calledOnce(openVolume);
        assert.deepEqual(
            (openVolume.firstCall.args as vscode.Uri[]).map((uri) => uri.toString()),
            [source.toString(), root.toString()],
        );
        sinon.assert.notCalled(start);
        await assert.rejects(
            Promise.resolve(files.readDirectory(root.with({ path: '/unrelated' }))),
        );
        await assert.rejects(Promise.resolve(files.delete(root, { recursive: true })));
        assert.equal(root.authority, 'Analysis #1.webrproj');
        const other = await webRProjectRoot(source.with({ path: '/another/Analysis #1.webrproj' }));
        assert.equal(other.authority, root.authority);
        assert.notEqual(webRProjectKey(root), webRProjectKey(other));
        assert.equal(
            webRProjectKey(vscode.Uri.joinPath(root, 'sub', 'fit.R')),
            webRProjectKey(root),
        );
        await assert.rejects(Promise.resolve(files.readDirectory(other)), /Reopen the original/);
    });

    test('existing workspaces and their children resolve using the original trusted source ID', async () => {
        const source = vscode.Uri.file(path.join(directory, 'Results.webrproj'));
        const named = await webRProjectRoot(source);
        const { id } = webRProjectAddress(named)!;
        const old = named.with({ authority: id, path: '/Results' });
        // These are the only locator and root values saved by the previous VSIX.
        saved.set('r.webR.projectSource.v1.' + id, source.toString());
        await files.readDirectory(vscode.Uri.joinPath(old, 'sub'));
        sinon.assert.calledOnce(openVolume);
        assert.equal((openVolume.firstCall.args[0] as vscode.Uri).toString(), source.toString());
        assert.equal(webRProjectAddress(old)?.id, id);
        assert.equal(
            webRProjectAddress(vscode.Uri.joinPath(old, 'sub', 'fit.R'))?.path,
            'sub/fit.R',
        );
        await assert.rejects(Promise.resolve(files.readDirectory(old.with({ path: '/unknown' }))));
        await assert.rejects(
            Promise.resolve(files.readDirectory(named.with({ authority: 'other.webrproj' }))),
        );
    });

    test('reselecting an original-format root in a saved multi-root workspace retains the other folders', async () => {
        const source = vscode.Uri.file(path.join(directory, 'Results.webrproj'));
        await writeFile(source.fsPath, await encodeProject(new Map()));
        const named = await webRProjectRoot(source);
        const old = named.with({ authority: webRProjectAddress(named)!.id, path: '/Results' });
        sandbox.stub(vscode.workspace, 'workspaceFolders').get(() => [
            { uri: old, name: 'Results', index: 0 },
            { uri: vscode.Uri.file(directory), name: 'data', index: 1 },
        ]);
        sandbox
            .stub(vscode.workspace, 'workspaceFile')
            .get(() => vscode.Uri.file(path.join(directory, 'data.code-workspace')));
        sandbox.stub(vscode.workspace, 'isTrusted').get(() => true);
        await open(source);
        sinon.assert.notCalled(openFolder);
        sinon.assert.calledOnce(start);
        assert.equal((start.firstCall.args[1] as vscode.Uri).toString(), old.toString());
    });

    test('project labels keep readable filenames and isolate equal paths on separate R hosts', async () => {
        const filename = 'Résumé @50% #1.WEBRPROJ';
        const source = vscode.Uri.from({ scheme: 'file', path: '/shared/' + filename });
        const a = await webRProjectRoot(source, 'host A');
        const b = await webRProjectRoot(source, 'host B');
        assert.equal(a.authority, filename);
        assert.equal(b.authority, filename);
        assert.notEqual(webRProjectAddress(a)?.id, webRProjectAddress(b)?.id);
        const restored = vscode.Uri.parse(a.toString());
        assert.equal(webRProjectKey(restored), webRProjectKey(a));
        assert.equal(webRProjectAddress(restored)?.path, '');
        assert.equal(restored.path.split('/').at(-1), 'Résumé @50% #1');
        const special = await webRProjectRoot(source.with({ path: '/shared/r:$(bug)#1.webrproj' }));
        assert.equal(webRProjectKey(vscode.Uri.parse(special.toString())), webRProjectKey(special));
    });

    test('reselecting a bundle locates an already-open workspace root in a fresh profile', async () => {
        const source = vscode.Uri.file(path.join(directory, 'Work.webrproj'));
        await writeFile(source.fsPath, await encodeProject(new Map()));
        const root = await webRProjectRoot(source);
        sandbox
            .stub(vscode.workspace, 'workspaceFolders')
            .get(() => [{ uri: root, name: 'Work', index: 0 }]);
        sandbox.stub(vscode.workspace, 'isTrusted').get(() => true);
        await assert.rejects(Promise.resolve(files.readDirectory(root)), /Reopen the original/);
        await open(source);
        sinon.assert.notCalled(openFolder);
        sinon.assert.calledOnce(start);
        assert.deepEqual(await files.readDirectory(root), [['fit.R', vscode.FileType.File]]);
    });

    test('a virtual root cannot expose an external project before the user trusts its source', async () => {
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').returns(undefined);
        sandbox
            .stub(vscode.workspace, 'getConfiguration')
            .callThrough()
            .withArgs('security.workspace.trust')
            .returns({ get: () => true } as unknown as vscode.WorkspaceConfiguration);
        const source = vscode.Uri.file(path.join(directory, 'external.webrproj'));
        await writeFile(source.fsPath, await encodeProject(new Map()));
        const root = await webRProjectRoot(source);
        trust.resolves(undefined);
        await open(source);
        sinon.assert.notCalled(openFolder);
        await assert.rejects(Promise.resolve(files.readDirectory(root)), /Reopen the original/);
        trust.resolves('Trust Project and Open');
        await open(source);
        await open(source);
        sinon.assert.calledTwice(trust);
        sinon.assert.calledTwice(openFolder);
    });

    test('an invalid archive leaves the original workspace open; creating a new project preserves existing files', async () => {
        const source = vscode.Uri.file(path.join(directory, 'original.webrproj'));
        const original = Buffer.from('original bytes');
        await writeFile(source.fsPath, original);
        await assert.rejects(open(source));
        const picker = sandbox.stub(vscode.window, 'showSaveDialog').resolves(source);
        await assert.rejects(create());
        assert.deepEqual(await readFile(source.fsPath), original);
        sinon.assert.notCalled(openFolder);
        const fresh = vscode.Uri.file(path.join(directory, 'new project'));
        picker.resolves(fresh);
        await create();
        assert.equal((await decodeProject(await readFile(fresh.fsPath + '.webrproj'))).size, 0);
        sinon.assert.calledOnce(openFolder);
    });
});
