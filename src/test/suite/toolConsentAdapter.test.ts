import * as assert from 'assert';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import launcher = require('../../interactive/launcher');
import type { AgentConfig, SessionManifest } from '../../interactive/protocol';
import { launchWithStartupJdv } from '../../interactive/startupJdv';
import { confirmStartupJdv, createToolConsentService } from '../../toolConsentAdapter';
import { TOOL_MINIMUM_VERSIONS } from '../../toolVersions';

suite('Managed package consent persistence', () => {
    test('dismissal applies to the same minimum version and a changed minimum prompts again', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-r-tool-adapter-'));
        const sandbox = sinon.createSandbox();
        const values = new Map<string, unknown>([
            ['jgdInstallPromptDismissedMinimumVersion', TOOL_MINIMUM_VERSIONS.jgd],
        ]);
        const globalState: vscode.Memento = {
            keys: () => [...values.keys()],
            get: <T>(key: string, fallback?: T) => (values.get(key) as T | undefined) ?? fallback,
            update: (key: string, value: unknown) => {
                values.set(key, value);
                return Promise.resolve();
            },
        };
        const update = sandbox.spy(globalState, 'update');
        const prompt = sandbox.stub(vscode.window, 'showWarningMessage');
        prompt.onFirstCall().resolves("Don't ask again" as never);
        prompt.onSecondCall().resolves('Install package' as never);
        const broker = createToolConsentService(directory, () => true, globalState, 5);
        try {
            await broker.start();
            assert.strictEqual(broker.canPrompt(['jgd'], 'once'), false);
            assert.strictEqual(broker.canPrompt(['jgd'], 'always'), true);
            // A prior minimum's dismissal permits an offer for the current minimum.
            values.set('jgdInstallPromptDismissedMinimumVersion', '0.0.1');
            assert.strictEqual(broker.canPrompt(['jgd'], 'once'), true);
            for (const [index, policy] of (['once', 'always'] as const).entries()) {
                const id = String(index + 1).repeat(32);
                const content = [
                    'vscode-r-package-consent-v1',
                    id,
                    'linux-x86_64|4.5',
                    policy,
                    '1',
                    'jgd',
                    TOOL_MINIMUM_VERSIONS.jgd,
                    '1.2.0',
                    'https://cloud.r-project.org',
                    policy === 'once' ? 'source' : 'win.binary',
                    policy === 'once' ? 'yes' : 'no',
                    '',
                ].join('\n');
                await fs.writeFile(path.join(directory, id + '.request'), content);
                const response = path.join(directory, id + '.response');
                const deadline = Date.now() + 3000;
                while (true) {
                    try {
                        assert.strictEqual(
                            await fs.readFile(response, 'utf8'),
                            policy === 'once' ? 'decline\n' : 'approve\n',
                        );
                        break;
                    } catch (error) {
                        if (
                            (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
                            Date.now() > deadline
                        ) {
                            throw error;
                        }
                        await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                }
            }
            assert.deepStrictEqual(update.args, [
                ['jgdInstallPromptDismissedMinimumVersion', TOOL_MINIMUM_VERSIONS.jgd],
            ]);
            assert.strictEqual(broker.canPrompt(['jgd'], 'once'), false);
            assert.strictEqual(broker.canPrompt(['jgd'], 'always'), true);
            assert.strictEqual(prompt.callCount, 2);
            assert.ok(prompt.firstCall.args[0].includes('(source; minimum '));
            assert.ok(prompt.secondCall.args[0].includes('(binary; minimum '));
        } finally {
            await broker.stop();
            sandbox.restore();
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    test('rstudioapi has its own dismissal key and prompt text', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-r-tool-adapter-'));
        const sandbox = sinon.createSandbox();
        const values = new Map<string, unknown>([
            ['jgdInstallPromptDismissedMinimumVersion', TOOL_MINIMUM_VERSIONS.jgd],
        ]);
        const globalState: vscode.Memento = {
            keys: () => [...values.keys()],
            get: <T>(key: string, fallback?: T) => (values.get(key) as T | undefined) ?? fallback,
            update: (key: string, value: unknown) => {
                values.set(key, value);
                return Promise.resolve();
            },
        };
        const update = sandbox.spy(globalState, 'update');
        const prompt = sandbox.stub(vscode.window, 'showWarningMessage');
        prompt.onFirstCall().resolves("Don't ask again" as never);
        const broker = createToolConsentService(directory, () => true, globalState, 5);
        try {
            await broker.start();
            // The remembered jgd choice does not hide the rstudioapi offer.
            assert.strictEqual(broker.canPrompt(['jgd'], 'once'), false);
            assert.strictEqual(broker.canPrompt(['rstudioapi'], 'once'), true);
            const id = '3'.repeat(32);
            await fs.writeFile(
                path.join(directory, id + '.request'),
                [
                    'vscode-r-package-consent-v1',
                    id,
                    'linux-x86_64|4.5',
                    'once',
                    '1',
                    'rstudioapi',
                    TOOL_MINIMUM_VERSIONS.rstudioapi,
                    '0.17.1',
                    'https://user:token@packages.example.com',
                    'source',
                    'no',
                    '',
                ].join('\n'),
            );
            const response = path.join(directory, id + '.response');
            const deadline = Date.now() + 3000;
            while (!(await fs.stat(response).catch(() => undefined)) && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert.strictEqual(await fs.readFile(response, 'utf8'), 'decline\n');
            assert.deepStrictEqual(update.args, [
                [
                    'rstudioapiInstallPromptDismissedMinimumVersion',
                    TOOL_MINIMUM_VERSIONS.rstudioapi,
                ],
            ]);
            assert.strictEqual(broker.canPrompt(['rstudioapi'], 'once'), false);
            assert.strictEqual(prompt.callCount, 1);
            const text = prompt.firstCall.args[0] as string;
            assert.ok(text.includes('rstudioapi 0.17.1'));
            assert.ok(text.includes('RStudio API emulation is optional'));
            assert.ok(!/plot/i.test(text));
            // The prompt hides repository credentials; the plan keeps them.
            assert.ok(text.includes('https://***@packages.example.com'));
            assert.ok(!text.includes('token'));
        } finally {
            await broker.stop();
            sandbox.restore();
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    test('skips Interactive jdv planning when installation was dismissed', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-r-jdv-dismissed-'));
        const sandbox = sinon.createSandbox();
        const log = sandbox.spy();
        const prompt = sandbox.stub(vscode.window, 'showWarningMessage');
        const context = {
            asAbsolutePath: (file: string) => path.join(directory, file),
            globalStorageUri: { fsPath: directory },
            globalState: {
                get: (key: string) =>
                    key === 'jdvInstallPromptDismissedMinimumVersion'
                        ? TOOL_MINIMUM_VERSIONS.jdv
                        : undefined,
            },
        } as vscode.ExtensionContext;
        const launch = sandbox.stub(launcher, 'launchAgent').callsFake(async (config) => {
            const setup = config.jdvStartup;
            assert.ok(setup);
            // A missing R executable makes an attempted plan observable in the log.
            await fs.writeFile(
                setup.environmentFile,
                `pid=${process.pid}\nrHome=${encodeURIComponent(directory)}\nruntime=test\n`,
            );
            await new Promise<void>((resolve, reject) => {
                const request = http.request(
                    {
                        socketPath: setup.endpoint,
                        method: 'POST',
                        headers: { authorization: setup.token },
                    },
                    (response) => {
                        response.resume();
                        response.once('end', resolve);
                        response.once('error', reject);
                    },
                );
                request.once('error', reject);
                request.end('{}');
            });
            return {} as SessionManifest;
        });
        try {
            await launchWithStartupJdv({ directory } as AgentConfig, '', undefined, context, log);
            assert.strictEqual(launch.callCount, 1);
            assert.strictEqual(prompt.callCount, 0);
            assert.deepStrictEqual(log.args, []);
        } finally {
            sandbox.restore();
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    test('a stale Interactive jdv answer does not save a dismissal and still counts as shown', async () => {
        const sandbox = sinon.createSandbox();
        const update = sandbox.stub().resolves();
        const state: vscode.Memento = {
            keys: () => [],
            get: <T>(_key: string, fallback?: T) => fallback,
            update,
        };
        let answer: (value: string) => void = () => assert.fail('Prompt was not shown');
        const choice = new Promise<string>((resolve) => {
            answer = resolve;
        });
        const prompt = sandbox.stub(vscode.window, 'showWarningMessage').returns(choice as never);
        const controller = new AbortController();
        const request = {
            id: 'startup',
            runtime: 'linux-x86_64|4.5',
            policy: 'once' as const,
            packages: [
                {
                    name: 'jdv',
                    minimumVersion: TOOL_MINIMUM_VERSIONS.jdv,
                    version: TOOL_MINIMUM_VERSIONS.jdv,
                    repository: 'https://cloud.r-project.org',
                    packageType: 'source',
                    sourceBuild: true,
                },
            ],
        };
        try {
            const result = confirmStartupJdv(request, state, controller.signal, () => true);
            assert.strictEqual(prompt.callCount, 1);
            controller.abort();
            answer("Don't ask again");
            assert.strictEqual(await result, false);
            assert.strictEqual(update.callCount, 0);
            assert.strictEqual(
                await confirmStartupJdv(request, state, new AbortController().signal, () => true),
                false,
            );
            assert.strictEqual(prompt.callCount, 1);
        } finally {
            sandbox.restore();
        }
    });
});
