import * as assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    registerWebRProjectTerminal,
    WEBR_PROJECT_TERMINAL_COMMAND,
    WEBR_PROJECT_TERMINAL_PROFILE,
    type WebRProjectTerminalTarget,
} from '../../webr/projectTerminal';

suite('webR project terminal', () => {
    const sandbox = sinon.createSandbox();
    let temp: string;
    let project: string;
    let worker: string;
    let resolve: sinon.SinonStub<[], Promise<WebRProjectTerminalTarget | undefined>>;
    let profile: vscode.TerminalProfileProvider;
    let open: () => Promise<void>;
    let registration: vscode.Disposable;
    let pty: vscode.Pseudoterminal | undefined;
    let cancellation: vscode.CancellationTokenSource;

    setup(async () => {
        temp = await mkdtemp(path.join(os.tmpdir(), 'webR terminal '));
        project = path.join(temp, 'saved project');
        worker = path.join(temp, 'worker');
        await Promise.all([
            mkdir(project),
            mkdir(path.join(worker, 'tmp'), { recursive: true }),
            mkdir(path.join(worker, 'home', 'web_user'), { recursive: true }),
        ]);
        const target: WebRProjectTerminalTarget = {
            name: 'Analysis.webrproj',
            resource: (input) => {
                assert.ok(input.startsWith('/') && !input.split('/').includes('..'));
                if (input === '/project' || input.startsWith('/project/')) {
                    return vscode.Uri.file(path.join(project, input.slice('/project'.length)));
                }
                return vscode.Uri.file(path.join(worker, input));
            },
        };
        resolve = sandbox
            .stub<[], Promise<WebRProjectTerminalTarget | undefined>>()
            .resolves(target);
        const disposable = new vscode.Disposable(() => {});
        const registerProfile = sandbox
            .stub(vscode.window, 'registerTerminalProfileProvider')
            .returns(disposable);
        const registerCommand = sandbox
            .stub(vscode.commands, 'registerCommand')
            .returns(disposable);
        registration = registerWebRProjectTerminal(resolve);
        assert.equal(registerProfile.firstCall.args[0], WEBR_PROJECT_TERMINAL_PROFILE);
        profile = registerProfile.firstCall.args[1];
        assert.equal(registerCommand.firstCall.args[0], WEBR_PROJECT_TERMINAL_COMMAND);
        open = registerCommand.firstCall.args[1];
        cancellation = new vscode.CancellationTokenSource();
    });

    teardown(async () => {
        pty?.close();
        pty = undefined;
        cancellation.dispose();
        registration.dispose();
        sandbox.restore();
        await rm(temp, { recursive: true, force: true });
    });

    async function terminal() {
        const selected = await profile.provideTerminalProfile(cancellation.token);
        assert.ok(selected && 'pty' in selected.options);
        assert.equal(selected.options.name, 'webR: Analysis.webrproj');
        assert.equal(selected.options.isTransient, true);
        pty = selected.options.pty;
        pty.open(undefined);
        const current = pty;
        return (line: string) =>
            new Promise<string>((done, reject) => {
                let entered = false,
                    text = '';
                const timer = setTimeout(() => {
                    listener.dispose();
                    reject(new Error('No terminal prompt after ' + line));
                }, 5000);
                const listener = current.onDidWrite((event) => {
                    if (!entered) {
                        if (event === '\r\n') {
                            entered = true;
                        }
                    } else if (event.startsWith('webR:') && event.endsWith('$ ')) {
                        clearTimeout(timer);
                        listener.dispose();
                        done(text);
                    } else {
                        text += event;
                    }
                });
                current.handleInput!(line + '\r');
            });
    }
    test('routes quoted paths and durable changes to the project and absolute paths to the worker', async () => {
        const send = await terminal();
        assert.equal(await send('pwd'), '/project\r\n');
        assert.equal(await send('mkdir -p "tool scripts/nested"'), '');
        assert.equal(await send("cd 'tool scripts'"), '');
        assert.equal(await send('pwd'), '/project/tool scripts\r\n');
        assert.equal(await send("echo 'R & webR' > nested/測試.R"), '');
        assert.equal(await send('echo second >> nested/測試.R'), '');
        assert.equal(await send('cat nested/測試.R'), 'R & webR\r\nsecond\r\n');
        assert.equal(await send('cp nested/測試.R /tmp/copy.R'), '');
        assert.equal(
            await readFile(path.join(worker, 'tmp', 'copy.R'), 'utf8'),
            'R & webR\nsecond\n',
        );
        assert.equal(await send('mv nested/測試.R moved.R'), '');
        assert.equal(await send('rmdir nested'), '');
        assert.equal(await send('ls'), 'moved.R\r\n');
        assert.equal(await send('rm moved.R'), '');
        assert.deepEqual(
            await vscode.workspace.fs.readDirectory(
                vscode.Uri.file(path.join(project, 'tool scripts')),
            ),
            [],
        );
        assert.equal(await send('cd /'), '');
        assert.equal(await send('ls'), 'home/\r\nproject/\r\ntmp/\r\n');
        assert.equal(await send('cd'), '');
        assert.equal(await send('pwd'), '/home/web_user\r\n');
        sinon.assert.calledOnce(resolve);
    });

    test('rejects unsupported shell syntax and displays control bytes as text', async () => {
        const send = await terminal();
        assert.match(await send('help'), /webR filesystem commands/);
        assert.match(await send('echo unsafe; touch marker'), /command chaining/);
        assert.match(await send('bash'), /Unknown webR filesystem command: bash/);
        assert.match(await send('echo "unterminated'), /Unclosed quote/);
        assert.match(await send('echo 1 > file extra'), /output|followed by/);
        assert.equal(await send('ls'), '');
        await writeFile(path.join(project, 'control.txt'), 'before\x1b]0;fake title\x07after\n');
        assert.equal(await send('cat control.txt'), 'before\\x1b]0;fake title\\x07after\r\n');
        assert.equal(await send('echo "two words" > "a b"'), '');
        assert.equal(await send('cat a\\ b'), 'two words\r\n');
        await send('echo old');
        assert.equal(await send('\x1b[A'), 'old\r\n');
    });

    test('cross-mount copies preserve bytes and failed copies and moves retain both filesystems', async () => {
        const send = await terminal();
        const payload = Buffer.from([0, 127, 128, 255]);
        await writeFile(path.join(worker, 'tmp', 'raw'), payload);
        assert.equal(await send('cp /tmp/raw .'), '');
        assert.deepEqual(await readFile(path.join(project, 'raw')), payload);
        assert.match(await send('mv raw /tmp/moved'), /between mounted filesystems/);
        assert.deepEqual(await readFile(path.join(project, 'raw')), payload);
        await assert.rejects(readFile(path.join(worker, 'tmp', 'moved')), { code: 'ENOENT' });

        await mkdir(path.join(project, 'dst', 'raw'), { recursive: true });
        await writeFile(path.join(project, 'dst', 'raw', 'keep'), 'preserve');
        assert.match(await send('cp raw dst'), /Cannot replace/);
        assert.match(await send('mv raw dst'), /Cannot replace/);
        await mkdir(path.join(project, 'src', 'raw'), { recursive: true });
        assert.match(await send('mv src/raw dst'), /not empty/);
        assert.equal(await readFile(path.join(project, 'dst', 'raw', 'keep'), 'utf8'), 'preserve');
        assert.equal(await send('cd /tmp'), '');
        assert.match(await send('rm -r /project'), /filesystem root/);
        assert.match(await send('mv /project /tmp/saved'), /filesystem root/);
    });

    test('requires existing parents, validates redirection before mutations, and accepts separate ls flags', async () => {
        const send = await terminal();
        assert.notEqual(await send('touch missing/a'), '');
        assert.notEqual(await send('echo text > missing/b'), '');
        assert.equal(await send('ls'), '');
        assert.equal(await send('mkdir target'), '');
        assert.match(await send('touch should-not-be-created > target'), /directory/);
        assert.equal(await send('ls'), 'target/\r\n');
        assert.equal(await send('echo hello > .hidden'), '');
        assert.match(await send('ls -l -a'), /\b6 \.hidden\r\n/);
    });

    test('a cancelled profile and a missing webR workspace never launch a native shell', async () => {
        const create = sandbox.stub(vscode.window, 'createTerminal');
        cancellation.cancel();
        assert.equal(await profile.provideTerminalProfile(cancellation.token), undefined);
        sinon.assert.notCalled(resolve);
        resolve.resolves(undefined);
        await assert.rejects(open(), /Open a .webrproj/);
        sinon.assert.notCalled(create);
    });
});
