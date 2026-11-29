import * as assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { decodeProject, encodeProject } from '../../webr/projectArchive';
import {
    registerWebRProjects,
    webRProjectRoot,
    type WebRProjectVolume,
} from '../../webr/projectWorkspace';

suite('webR project workspace opener', () => {
    const sandbox = sinon.createSandbox();
    let directory: string;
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
        const fsRegistration = sandbox
            .stub(vscode.workspace, 'registerFileSystemProvider')
            .returns(disposable);
        const commands = sandbox.stub(vscode.commands, 'registerCommand').returns(disposable);
        openFolder = sandbox.stub(vscode.commands, 'executeCommand').resolves();
        const saved = new Map<string, unknown>();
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
            { globalState: state, workspaceState: state } as vscode.ExtensionContext,
            {
                accepts: (uri) => uri.scheme === 'file',
                open: openVolume,
                start,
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
        sinon.assert.calledOnceWithExactly(openFolder, 'vscode.openFolder', root, {
            forceReuseWindow: true,
        });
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
        assert.notEqual(
            root.authority,
            (await webRProjectRoot(source.with({ path: '/another/Analysis #1.webrproj' })))
                .authority,
        );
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
