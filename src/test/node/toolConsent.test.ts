import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileConsentService } from '../../fileConsent';
import {
    parseToolConsentRequest,
    ToolConsentChoice,
    ToolConsentRequest,
    ToolConsentService,
    ToolConsentSessionState,
} from '../../toolConsent';

type Policy = 'always' | 'once';

function requestContent(
    id: string,
    policy: Policy,
    version = '1.2.0',
    packageName = 'jgd',
    minimumVersion = '0.1.0',
): string {
    return [
        'vscode-r-package-consent-v1',
        id,
        'linux-x86_64|4.5',
        policy,
        '1',
        packageName,
        minimumVersion,
        version,
        'https://cloud.r-project.org',
        'source',
        'yes',
        '',
    ].join('\n');
}

async function waitForFile(file: string): Promise<string> {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
        try {
            return await fs.readFile(file, 'utf8');
        } catch {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    }
    throw new Error(`Timed out waiting for ${file}`);
}

suite('managed package consent bridge', () => {
    let directory: string;
    let dismissed: Set<string>;
    let failPreferenceSave: boolean;
    let choice: ToolConsentChoice;
    let prompts: ToolConsentRequest[];
    let sessionState: ToolConsentSessionState;
    const services: ToolConsentService[] = [];

    setup(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-r-package-consent-'));
        dismissed = new Set();
        failPreferenceSave = false;
        choice = 'install';
        prompts = [];
        sessionState = { promptedPackages: new Set() };
    });

    teardown(async () => {
        await Promise.all(services.splice(0).map((service) => service.stop()));
        await fs.rm(directory, { recursive: true, force: true });
    });

    function service(
        prompt?: (request: ToolConsentRequest) => Promise<ToolConsentChoice>,
        requestDirectory = directory,
    ): ToolConsentService {
        const result = new ToolConsentService({
            directory: requestDirectory,
            isEnabled: () => true,
            isPromptEnabled: (name) => !dismissed.has(name),
            sessionState,
            rememberPromptDismissal: (name) => {
                if (failPreferenceSave) {
                    return Promise.reject(new Error('global state unavailable'));
                }
                dismissed.add(name);
                return Promise.resolve();
            },
            prompt: async (request) => {
                prompts.push(request);
                return prompt ? prompt(request) : choice;
            },
            intervalMs: 5,
        });
        services.push(result);
        return result;
    }

    async function writeRequest(
        id: string,
        policy: Policy,
        version?: string,
        requestDirectory = directory,
        packageName?: string,
    ): Promise<string> {
        const request = path.join(requestDirectory, `${id}.request`);
        await fs.writeFile(request, requestContent(id, policy, version, packageName));
        return request;
    }

    test('advertises only running Interactive jdv consent services', async () => {
        const makeService = () => {
            const result = new ToolConsentService({
                directory,
                isEnabled: () => true,
                isPromptEnabled: () => true,
                sessionState,
                rememberPromptDismissal: () => Promise.resolve(),
                prompt: () => Promise.resolve('notNow'),
                publishJdvAvailability: true,
            });
            services.push(result);
            return result;
        };
        const markers = async () =>
            (await fs.readdir(directory)).filter((file) => file.startsWith('.jdv-consent-live-'));
        const first = makeService();
        const second = makeService();
        await first.start();
        const [firstMarker] = await markers();
        assert.ok(firstMarker);
        await second.start();
        assert.equal((await markers()).length, 2);
        await first.stop();
        const [remaining] = await markers();
        assert.ok(remaining);
        assert.notEqual(remaining, firstMarker);
        await second.stop();
        assert.deepEqual(await markers(), []);
    });

    test('only an accepted agent response records a preference or consumes a once offer', async () => {
        const submitted: string[] = [];
        const options = {
            directory,
            isEnabled: () => true,
            isPromptEnabled: (name: string) => !dismissed.has(name),
            sessionState,
            rememberPromptDismissal: (name: string) => {
                dismissed.add(name);
                return Promise.resolve();
            },
            prompt: (request: ToolConsentRequest): Promise<ToolConsentChoice> => {
                prompts.push(request);
                return Promise.resolve('dontAskAgain');
            },
            publishResponse: (id: string, content: string, response: string) => {
                assert.equal(content, requestContent(id, 'once', undefined, 'jdv'));
                assert.equal(response, 'decline');
                submitted.push(id);
                return Promise.resolve<'cancel' | 'decline'>(id === 'stale' ? 'cancel' : 'decline');
            },
            intervalMs: 5,
        };
        const broker = new ToolConsentService(options);
        services.push(broker);
        await broker.start();
        const waitForDecision = async (id: string) => {
            const deadline = Date.now() + 3000;
            while (!submitted.includes(id) && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
            assert.ok(submitted.includes(id));
            await settled();
        };
        await writeRequest('stale', 'once', undefined, directory, 'jdv');
        await waitForDecision('stale');
        assert.deepEqual([...dismissed], []);
        assert.deepEqual([...sessionState.promptedPackages], []);
        await writeRequest('accepted', 'once', undefined, directory, 'jdv');
        await waitForDecision('accepted');
        assert.deepEqual([...dismissed], ['jdv']);
        assert.deepEqual([...sessionState.promptedPackages], ['jdv']);
        assert.deepEqual((await fs.readdir(directory)).sort(), [
            'accepted.request',
            'stale.request',
        ]);
    });

    test('stopping delegated consent leaves the pending R request available for the next lease', async () => {
        let finish!: (choice: ToolConsentChoice) => void;
        const prompt = new Promise<ToolConsentChoice>((resolve) => {
            finish = resolve;
        });
        const options = {
            directory,
            isEnabled: () => true,
            isPromptEnabled: () => true,
            sessionState,
            rememberPromptDismissal: (name: string) => {
                dismissed.add(name);
                return Promise.resolve();
            },
            prompt: async (request: ToolConsentRequest) => {
                prompts.push(request);
                return prompt;
            },
            intervalMs: 5,
        };
        let submissions = 0;
        const broker = new ToolConsentService({
            ...options,
            publishResponse: () => {
                submissions++;
                return Promise.resolve('cancel');
            },
        });
        services.push(broker);
        await broker.start();
        await writeRequest('handoff', 'once', undefined, directory, 'jdv');
        const deadline = Date.now() + 3000;
        try {
            while (!prompts.length && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
            assert.equal(prompts.length, 1);
            await broker.stop();
            assert.deepEqual(await fs.readdir(directory), ['handoff.request']);
            assert.deepEqual([...(sessionState.promptingPackages ?? [])], []);
        } finally {
            finish('dontAskAgain');
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(submissions, 0);
        assert.deepEqual([...dismissed], []);
        assert.deepEqual([...sessionState.promptedPackages], []);
    });

    test('explicit jgd asks on each request and does not alter automatic prompt preference', async () => {
        const broker = service();
        await broker.start();
        assert.strictEqual(broker.canPrompt(['jgd'], 'always'), true);
        assert.strictEqual(broker.canPrompt(['jgd'], 'once'), true);
        assert.strictEqual(broker.canPrompt(['unlisted'], 'always'), false);
        assert.strictEqual(broker.canPrompt([], 'always'), false);
        for (const id of ['1'.repeat(32), '2'.repeat(32)]) {
            await writeRequest(id, 'always');
            assert.strictEqual(
                await waitForFile(path.join(directory, `${id}.response`)),
                'approve\n',
            );
            await fs.rm(path.join(directory, `${id}.request`), { force: true });
            await fs.rm(path.join(directory, `${id}.response`), { force: true });
        }
        assert.strictEqual(prompts.length, 2);
        assert.strictEqual(dismissed.size, 0);
        assert.deepStrictEqual(prompts[0].packages, [
            {
                name: 'jgd',
                minimumVersion: '0.1.0',
                version: '1.2.0',
                repository: 'https://cloud.r-project.org',
                packageType: 'source',
                sourceBuild: true,
            },
        ]);
    });

    test('parses package plans written with Windows CRLF line endings', () => {
        const id = 'b'.repeat(32);
        const request = parseToolConsentRequest(
            id,
            requestContent(id, 'always').replace(/\n/g, '\r\n'),
        );
        assert.strictEqual(request.policy, 'always');
        assert.strictEqual(request.packages[0].sourceBuild, true);
    });

    test('automatic prompt is limited to one per host session across services', async () => {
        const first = service();
        await first.start();
        const firstId = '3'.repeat(32);
        choice = 'notNow';
        await writeRequest(firstId, 'once');
        assert.strictEqual(
            await waitForFile(path.join(directory, `${firstId}.response`)),
            'decline\n',
        );
        await settled();
        assert.strictEqual(dismissed.size, 0);
        assert.deepStrictEqual([...sessionState.promptedPackages], ['jgd']);
        assert.strictEqual(first.canPrompt(['jgd'], 'once'), false);
        await first.stop();

        const secondDirectory = path.join(directory, 'another-service');
        await fs.mkdir(secondDirectory);
        const secondService = service(undefined, secondDirectory);
        await secondService.start();
        assert.strictEqual(secondService.canPrompt(['jgd'], 'once'), false);
        const secondId = '4'.repeat(32);
        await writeRequest(secondId, 'once', undefined, secondDirectory);
        assert.strictEqual(
            await waitForFile(path.join(secondDirectory, `${secondId}.response`)),
            'decline\n',
        );
        assert.strictEqual(prompts.length, 1);
        await secondService.stop();

        // A fresh state represents a new VS Code extension-host session.
        sessionState = { promptedPackages: new Set() };
        const newHostDirectory = path.join(directory, 'new-host');
        await fs.mkdir(newHostDirectory);
        const nextHost = service(undefined, newHostDirectory);
        await nextHost.start();
        assert.strictEqual(nextHost.canPrompt(['jgd'], 'once'), true);
        choice = 'install';
        const thirdId = '5'.repeat(32);
        await writeRequest(thirdId, 'once', undefined, newHostDirectory);
        assert.strictEqual(
            await waitForFile(path.join(newHostDirectory, `${thirdId}.response`)),
            'approve\n',
        );
        assert.strictEqual(prompts.length, 2);
    });

    test("only Don't ask again persists suppression; explicit requests ignore it", async () => {
        const broker = service();
        await broker.start();
        choice = 'dontAskAgain';
        const firstId = '6'.repeat(32);
        assert.strictEqual(broker.canPrompt(['jgd'], 'once'), true);
        await writeRequest(firstId, 'once');
        assert.strictEqual(
            await waitForFile(path.join(directory, `${firstId}.response`)),
            'decline\n',
        );
        await settled();
        assert.deepStrictEqual([...dismissed], ['jgd']);
        assert.strictEqual(broker.canPrompt(['jgd'], 'once'), false);
        assert.strictEqual(broker.canPrompt(['jgd'], 'always'), true);

        choice = 'install';
        const explicitId = '7'.repeat(32);
        await writeRequest(explicitId, 'always');
        assert.strictEqual(
            await waitForFile(path.join(directory, `${explicitId}.response`)),
            'approve\n',
        );
        assert.strictEqual(prompts.length, 2);
        await broker.stop();

        sessionState = { promptedPackages: new Set() };
        const nextHostDirectory = path.join(directory, 'next-host');
        await fs.mkdir(nextHostDirectory);
        const nextHost = service(undefined, nextHostDirectory);
        await nextHost.start();
        const suppressedId = '8'.repeat(32);
        await writeRequest(suppressedId, 'once', undefined, nextHostDirectory);
        assert.strictEqual(
            await waitForFile(path.join(nextHostDirectory, `${suppressedId}.response`)),
            'decline\n',
        );
        assert.strictEqual(prompts.length, 2);
    });

    test('parallel automatic requests show one prompt and a changed plan cannot be approved', async () => {
        let finishPrompt!: (value: ToolConsentChoice) => void;
        const broker = service(
            () =>
                new Promise((resolve) => {
                    finishPrompt = resolve;
                }),
        );
        const firstId = '7'.repeat(32);
        const secondId = '8'.repeat(32);
        await writeRequest(firstId, 'once');
        await writeRequest(secondId, 'once');
        await broker.start();
        const deadline = Date.now() + 3000;
        while (prompts.length === 0 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.strictEqual(prompts.length, 1);
        const promptedId = prompts[0].id;
        // The other request is not refused: it was never shown.
        const declinedId = promptedId === firstId ? secondId : firstId;
        assert.strictEqual(
            await waitForFile(path.join(directory, `${declinedId}.response`)),
            'cancel\n',
        );
        await fs.writeFile(
            path.join(directory, `${promptedId}.request`),
            requestContent(promptedId, 'once', '1.3.0'),
        );
        finishPrompt('install');
        assert.strictEqual(
            await waitForFile(path.join(directory, `${promptedId}.response`)),
            'cancel\n',
        );
    });

    test('a once prompt open in one window leaves the request of another undecided', async () => {
        let finishPrompt!: (value: ToolConsentChoice) => void;
        const first = service(
            () =>
                new Promise((resolve) => {
                    finishPrompt = resolve;
                }),
        );
        const otherDirectory = path.join(directory, 'other-window');
        await fs.mkdir(otherDirectory);
        const second = service(undefined, otherDirectory);
        await first.start();
        await second.start();
        await writeRequest('1'.repeat(32), 'once');
        while (prompts.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        // The other window shares this host's once offers, but the user has
        // not decided this one yet, so R must not remember a refusal.
        await writeRequest('2'.repeat(32), 'once', undefined, otherDirectory);
        assert.strictEqual(
            await waitForFile(path.join(otherDirectory, `${'2'.repeat(32)}.response`)),
            'cancel\n',
        );
        assert.strictEqual(prompts.length, 1);
        finishPrompt('dismiss');
        assert.strictEqual(
            await waitForFile(path.join(directory, `${'1'.repeat(32)}.response`)),
            'cancel\n',
        );
        await settled();
        // A prompt closed without a choice frees the offer for every window.
        choice = 'notNow';
        assert.strictEqual(
            await answerFor('3'.repeat(32), 'once', 'jgd', otherDirectory),
            'decline\n',
        );
        assert.strictEqual(prompts.length, 2);
        // After the user's refusal, every window answers decline.
        assert.strictEqual(await answerFor('4'.repeat(32), 'once', 'jgd'), 'decline\n');
        assert.strictEqual(prompts.length, 2);
    });

    test('an approval that R does not receive leaves the once offer unused', async () => {
        let finishPrompt!: (value: ToolConsentChoice) => void;
        const broker = service(
            () =>
                new Promise((resolve) => {
                    finishPrompt = resolve;
                }),
        );
        await broker.start();
        const id = '5'.repeat(32);
        await writeRequest(id, 'once');
        while (prompts.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await fs.writeFile(
            path.join(directory, `${id}.request`),
            requestContent(id, 'once', '1.3.0'),
        );
        finishPrompt('install');
        assert.strictEqual(await waitForFile(path.join(directory, `${id}.response`)), 'cancel\n');
        await settled();
        assert.strictEqual(sessionState.promptedPackages.size, 0);
        assert.strictEqual(broker.canPrompt(['jgd'], 'once'), true);
    });

    test('stopping frees the once offer while its prompt is still open', async () => {
        let finishFirst!: (value: ToolConsentChoice) => void;
        const first = service(
            () =>
                new Promise<ToolConsentChoice>((resolve) => {
                    finishFirst = resolve;
                }),
        );
        const otherDirectory = path.join(directory, 'next-window');
        await fs.mkdir(otherDirectory);
        let finishSecond!: (value: ToolConsentChoice) => void;
        const second = service(
            () =>
                new Promise<ToolConsentChoice>((resolve) => {
                    finishSecond = resolve;
                }),
            otherDirectory,
        );
        await first.start();
        await second.start();
        await writeRequest('6'.repeat(32), 'once');
        while (prompts.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.strictEqual(second.canPrompt(['jgd'], 'once'), false);
        await first.stop();
        assert.strictEqual(
            await waitForFile(path.join(directory, `${'6'.repeat(32)}.response`)),
            'cancel\n',
        );
        await settled();
        // The dialog never closed, yet the window that took over may offer again.
        assert.strictEqual(second.canPrompt(['jgd'], 'once'), true);
        await writeRequest('7'.repeat(32), 'once', undefined, otherDirectory);
        while (prompts.length === 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        // Control comes back and the stale dialog is answered: the choice is ignored.
        await first.start();
        finishFirst('dontAskAgain');
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.strictEqual(dismissed.size, 0);
        assert.ok(sessionState.promptingPackages?.has('jgd'));
        assert.strictEqual(sessionState.promptedPackages.size, 0);
        finishSecond('install');
        assert.strictEqual(
            await waitForFile(path.join(otherDirectory, `${'7'.repeat(32)}.response`)),
            'approve\n',
        );
        await settled();
        assert.deepStrictEqual([...sessionState.promptedPackages], ['jgd']);
    });

    test('stopping while an answer is published keeps the once offer until it is settled', async () => {
        let finishPrompt!: (value: ToolConsentChoice) => void;
        const broker = service(
            () =>
                new Promise<ToolConsentChoice>((resolve) => {
                    finishPrompt = resolve;
                }),
        );
        await broker.start();
        const id = '8'.repeat(32);
        await writeRequest(id, 'once');
        while (prompts.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        finishPrompt('notNow');
        // The refusal is now being written; stopping must not free the offer
        // before it is recorded, or another window could show it again.
        await new Promise((resolve) => setImmediate(resolve));
        const stopped = broker.stop();
        const state = sessionState;
        assert.ok(state.promptingPackages?.has('jgd') || state.promptedPackages.has('jgd'));
        await stopped;
        // Whether the refusal went out before the stop or turned into a
        // cancellation, the once state matches what R received.
        const response = await waitForFile(path.join(directory, `${id}.response`));
        await settled();
        assert.ok(response === 'decline\n' || response === 'cancel\n', response);
        assert.strictEqual(state.promptedPackages.has('jgd'), response === 'decline\n');
        assert.ok(!state.promptingPackages?.has('jgd'));
    });

    test('a service that lost control publishes no refusal', async () => {
        let enabled = true;
        const bridge = new FileConsentService<string>({
            directory,
            requestName: /^[a-z]+\.request$/,
            maxBytes: 1024,
            intervalMs: 5,
            isEnabled: () => enabled,
            parseRequest: (id) => id,
            processRequest: async (_request, respond) => {
                // Control moves to another window just as the user declines here.
                enabled = false;
                await respond('decline');
            },
            undecided: 'cancel',
        });
        await bridge.start();
        try {
            await fs.writeFile(path.join(directory, 'moved.request'), 'request\n');
            // R would remember a refusal, so the window that took over decides instead.
            assert.strictEqual(
                await waitForFile(path.join(directory, 'moved.response')),
                'cancel\n',
            );
        } finally {
            await bridge.stop();
        }
    });

    test('a request far past the size limit is answered without reading it whole', async function () {
        // NTFS does not make a sparse file by extending it, so the request
        // would take gigabytes of disk there.
        if (process.platform === 'win32') {
            this.skip();
        }
        const bridge = new FileConsentService<string>({
            directory,
            requestName: /^[a-z]+\.request$/,
            maxBytes: 1024,
            intervalMs: 5,
            isEnabled: () => true,
            parseRequest: (id) => id,
            processRequest: () => Promise.reject(new Error('An oversized request is never parsed')),
            undecided: 'cancel',
        });
        // Larger than Node reads into one buffer, so reading it whole fails.
        const request = path.join(directory, 'huge.tmp');
        await fs.writeFile(request, '');
        await fs.truncate(request, 2 ** 31 + 1);
        await fs.rename(request, path.join(directory, 'huge.request'));
        await bridge.start();
        try {
            assert.strictEqual(
                await waitForFile(path.join(directory, 'huge.response')),
                'cancel\n',
            );
        } finally {
            await bridge.stop();
        }
    });

    test("Don't ask again is kept only with the refusal R receives", async () => {
        let saved = 0;
        let responseSeen = false;
        const id = '9'.repeat(31) + '8';
        const broker = new ToolConsentService({
            directory,
            isEnabled: () => true,
            isPromptEnabled: (name) => !dismissed.has(name),
            sessionState,
            rememberPromptDismissal: (name) => {
                // The refusal is already readable when the choice is stored.
                responseSeen = fsSync.existsSync(path.join(directory, `${id}.response`));
                saved += 1;
                dismissed.add(name);
                return Promise.resolve();
            },
            prompt: () => Promise.resolve('dontAskAgain'),
            intervalMs: 5,
        });
        services.push(broker);
        await broker.start();
        assert.strictEqual(await answerFor(id, 'once', 'jgd'), 'decline\n');
        assert.strictEqual(saved, 1);
        assert.ok(responseSeen);
    });

    test("Don't ask again for a request R stopped waiting for keeps no preference", async () => {
        let finishPrompt!: (value: ToolConsentChoice) => void;
        const broker = service(
            () =>
                new Promise<ToolConsentChoice>((resolve) => {
                    finishPrompt = resolve;
                }),
        );
        await broker.start();
        const id = 'c'.repeat(31) + 'd';
        const request = await writeRequest(id, 'once');
        while (prompts.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        // R's wait expires and it removes its request while the prompt is open.
        await fs.rm(request);
        finishPrompt('dontAskAgain');
        await settled();
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.strictEqual(fsSync.existsSync(path.join(directory, `${id}.response`)), false);
        assert.strictEqual(dismissed.size, 0);
        assert.strictEqual(sessionState.promptedPackages.size, 0);
        assert.strictEqual(broker.canPrompt(['jgd'], 'once'), true);
    });

    test('a request R gave up on frees its once offer while its prompt stays open', async () => {
        const finishers: ((value: ToolConsentChoice) => void)[] = [];
        const broker = service(
            () =>
                new Promise<ToolConsentChoice>((resolve) => {
                    finishers.push(resolve);
                }),
        );
        await broker.start();
        const stale = 'e'.repeat(32);
        const request = await writeRequest(stale, 'once');
        while (prompts.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        // R's wait expires while the notification is still open, and another
        // R process asks for the same package.
        await fs.rm(request);
        const retry = 'f'.repeat(32);
        await writeRequest(retry, 'once');
        const deadline = Date.now() + 3000;
        while (prompts.length === 1 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.strictEqual(prompts.length, 2, 'The retry was not offered');
        assert.strictEqual(prompts[1].id, retry);
        // The stale notification is answered: it neither stores a preference
        // nor frees the offer the retry holds.
        finishers[0]('dontAskAgain');
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.strictEqual(dismissed.size, 0);
        assert.strictEqual(sessionState.promptedPackages.size, 0);
        assert.ok(sessionState.promptingPackages?.has('jgd'));
        assert.strictEqual(fsSync.existsSync(path.join(directory, `${stale}.response`)), false);
        finishers[1]('install');
        assert.strictEqual(
            await waitForFile(path.join(directory, `${retry}.response`)),
            'approve\n',
        );
        await settled();
        assert.deepStrictEqual([...sessionState.promptedPackages], ['jgd']);
    });

    test('an Interactive request R gave up on sends no answer to the agent', async () => {
        const finishers: ((value: ToolConsentChoice) => void)[] = [];
        const submitted: string[] = [];
        const broker = new ToolConsentService({
            directory,
            isEnabled: () => true,
            isPromptEnabled: (name) => !dismissed.has(name),
            sessionState,
            rememberPromptDismissal: (name) => {
                dismissed.add(name);
                return Promise.resolve();
            },
            prompt: (request) => {
                prompts.push(request);
                return new Promise<ToolConsentChoice>((resolve) => {
                    finishers.push(resolve);
                });
            },
            intervalMs: 5,
            publishResponse: (id, _content, response) => {
                submitted.push(`${id}:${response}`);
                return Promise.resolve(response);
            },
        });
        services.push(broker);
        await broker.start();
        const request = await writeRequest('stale', 'once', undefined, directory, 'jdv');
        while (prompts.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await fs.rm(request);
        await writeRequest('retry', 'once', undefined, directory, 'jdv');
        const deadline = Date.now() + 3000;
        while (prompts.length === 1 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.strictEqual(prompts.length, 2, 'The retry was not offered');
        finishers[0]('dontAskAgain');
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepStrictEqual(submitted, []);
        assert.strictEqual(dismissed.size, 0);
        finishers[1]('notNow');
        await settled();
        assert.deepStrictEqual(submitted, ['retry:decline']);
        assert.deepStrictEqual([...sessionState.promptedPackages], ['jdv']);
    });

    test("stopping before Don't ask again is answered keeps no preference", async () => {
        let finishPrompt!: (value: ToolConsentChoice) => void;
        const broker = service(
            () =>
                new Promise<ToolConsentChoice>((resolve) => {
                    finishPrompt = resolve;
                }),
        );
        await broker.start();
        const id = 'a'.repeat(31) + 'b';
        await writeRequest(id, 'once');
        while (prompts.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await broker.stop();
        finishPrompt('dontAskAgain');
        assert.strictEqual(await waitForFile(path.join(directory, `${id}.response`)), 'cancel\n');
        await settled();
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.strictEqual(dismissed.size, 0);
    });

    test('a failed automatic dismissal save never grants installation', async () => {
        failPreferenceSave = true;
        choice = 'dontAskAgain';
        const broker = service();
        await broker.start();
        const id = '9'.repeat(32);
        await writeRequest(id, 'once');
        assert.strictEqual(await waitForFile(path.join(directory, `${id}.response`)), 'decline\n');
        await settled();
        assert.strictEqual(prompts.length, 1);
        assert.strictEqual(dismissed.size, 0);
    });

    test('Not now, dismiss, and install do not change persistent suppression', async () => {
        for (const [index, result] of (['notNow', 'dismiss', 'install'] as const).entries()) {
            dismissed.clear();
            choice = result;
            sessionState = { promptedPackages: new Set() };
            const hostDirectory = path.join(directory, `host-${index}`);
            await fs.mkdir(hostDirectory);
            const broker = service(undefined, hostDirectory);
            await broker.start();
            const id = String(index + 1).repeat(32);
            await writeRequest(id, 'once', undefined, hostDirectory);
            const expected = { install: 'approve\n', notNow: 'decline\n', dismiss: 'cancel\n' };
            assert.strictEqual(
                await waitForFile(path.join(hostDirectory, `${id}.response`)),
                expected[result],
            );
            await settled();
            assert.strictEqual(dismissed.size, 0);
            // A prompt closed without a choice may be shown again in this host.
            assert.strictEqual(sessionState.promptedPackages.size, result === 'dismiss' ? 0 : 1);
        }
    });

    test('shutdown while an automatic prompt is pending cannot publish a late approval', async () => {
        let finishPrompt!: (value: ToolConsentChoice) => void;
        let promptStarted!: () => void;
        let dismissals = 0;
        const started = new Promise<void>((resolve) => {
            promptStarted = resolve;
        });
        const broker = new ToolConsentService({
            directory,
            isEnabled: () => true,
            isPromptEnabled: () => true,
            sessionState,
            rememberPromptDismissal: () => {
                dismissals++;
                return Promise.resolve();
            },
            prompt: async (request) => {
                prompts.push(request);
                promptStarted();
                return new Promise((resolve) => {
                    finishPrompt = resolve;
                });
            },
            intervalMs: 5,
        });
        services.push(broker);
        await broker.start();
        const id = 'a'.repeat(32);
        await writeRequest(id, 'once');
        await started;
        await broker.stop();
        finishPrompt('install');
        // Stopping is not the user's refusal, so R may offer again later.
        assert.strictEqual(await waitForFile(path.join(directory, `${id}.response`)), 'cancel\n');
        assert.strictEqual(prompts.length, 1);
        assert.strictEqual(dismissals, 0);
    });

    /** Waits until no once prompt is held, so its outcome has been recorded. */
    async function settled(): Promise<void> {
        const deadline = Date.now() + 3000;
        while (sessionState.promptingPackages?.size && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.ok(!sessionState.promptingPackages?.size, 'A once prompt is still held');
    }

    async function answerFor(
        id: string,
        policy: Policy,
        packageName: string,
        requestDirectory = directory,
    ): Promise<string> {
        await writeRequest(id, policy, undefined, requestDirectory, packageName);
        const response = await waitForFile(path.join(requestDirectory, `${id}.response`));
        await settled();
        return response;
    }

    test('automatic prompts are tracked per package within one host session', async () => {
        const broker = service();
        await broker.start();
        choice = 'notNow';
        assert.strictEqual(broker.canPrompt(['rstudioapi'], 'once'), true);
        assert.strictEqual(await answerFor('c'.repeat(32), 'once', 'jgd'), 'decline\n');
        // Offering jgd must not use up the offer for rstudioapi in the same startup.
        assert.strictEqual(broker.canPrompt(['jgd'], 'once'), false);
        assert.strictEqual(broker.canPrompt(['rstudioapi'], 'once'), true);
        choice = 'install';
        assert.strictEqual(await answerFor('d'.repeat(32), 'once', 'rstudioapi'), 'approve\n');
        assert.deepStrictEqual(
            prompts.map((request) => request.packages[0].name),
            ['jgd', 'rstudioapi'],
        );
        // Each package is offered once per host session. An offer that was
        // approved is not repeated, but that is not the user's refusal.
        assert.strictEqual(await answerFor('e'.repeat(32), 'once', 'rstudioapi'), 'cancel\n');
        assert.strictEqual(await answerFor('f'.repeat(32), 'once', 'jgd'), 'decline\n');
        assert.strictEqual(prompts.length, 2);
        assert.deepStrictEqual([...sessionState.promptedPackages].sort(), ['jgd', 'rstudioapi']);
    });

    test("Don't ask again is remembered only for its own package", async () => {
        const broker = service();
        await broker.start();
        choice = 'dontAskAgain';
        assert.strictEqual(await answerFor('1'.repeat(32), 'once', 'rstudioapi'), 'decline\n');
        assert.deepStrictEqual([...dismissed], ['rstudioapi']);
        assert.strictEqual(broker.canPrompt(['rstudioapi'], 'once'), false);
        assert.strictEqual(broker.canPrompt(['jgd'], 'once'), true);

        // A new host session still honors the remembered choice for rstudioapi only.
        sessionState = { promptedPackages: new Set() };
        const nextHostDirectory = path.join(directory, 'next-host');
        await fs.mkdir(nextHostDirectory);
        const nextHost = service(undefined, nextHostDirectory);
        await nextHost.start();
        assert.strictEqual(nextHost.canPrompt(['rstudioapi'], 'once'), false);
        assert.strictEqual(nextHost.canPrompt(['jgd'], 'once'), true);
        assert.strictEqual(
            await answerFor('2'.repeat(32), 'once', 'rstudioapi', nextHostDirectory),
            'decline\n',
        );
        assert.strictEqual(prompts.length, 1);
        choice = 'install';
        assert.strictEqual(
            await answerFor('3'.repeat(32), 'once', 'jgd', nextHostDirectory),
            'approve\n',
        );
        assert.strictEqual(prompts.length, 2);
    });

    test('packages outside the allowlist are declined without a prompt', async () => {
        const broker = service();
        await broker.start();
        assert.strictEqual(await answerFor('4'.repeat(32), 'always', 'unlisted'), 'decline\n');
        assert.strictEqual(prompts.length, 0);
    });

    test('the prompt request carries the package and policy', async () => {
        const broker = service();
        await broker.start();
        assert.strictEqual(await answerFor('5'.repeat(32), 'once', 'rstudioapi'), 'approve\n');
        assert.strictEqual(prompts[0].policy, 'once');
        assert.strictEqual(prompts[0].packages[0].name, 'rstudioapi');
    });
});
