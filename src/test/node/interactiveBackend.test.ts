import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { createServer } from 'http';
import * as net from 'net';
import * as sinon from 'sinon';
import { spawn } from 'child_process';
import { localEndpoint } from '../../interactive/transport';
import { JsonLines } from '../../interactive/framing';
import { SESS_PROTOCOL_VERSION, WORKSPACE_VIEW_LATE_MESSAGE } from '../../sessProtocol';
import { SessBridge, SessRequestTimeoutError } from '../../interactive/backends/sessBridge';
import {
    disposeInteractiveJdvHostOnControlLoss,
    watchInteractiveJdvHost,
} from '../../interactive/jdvAddress';
import { SessionAgent } from '../../interactive/agent';
import { AgentClient } from '../../interactive/client';
import { readSessionManifest } from '../../interactive/launcher';
import { STOP_REQUEST_TIMEOUT_MS, stopSession } from '../../interactive/sessionLifecycle';
import {
    AgentConfig,
    ExecutionRecord,
    SessionEvent,
    SessionManifest,
    Submission,
} from '../../interactive/protocol';
import {
    BackendEvent,
    ClientReply,
    DispatchNotSentError,
    type DispatchOptions,
    InspectionRequest,
    SessionBackend,
    StopRefusedError,
} from '../../interactive/backend';
import { readExecutionRecords } from '../../interactive/journal';
import {
    backendDescriptor,
    backendDefinition,
    createBackend,
    prepareBackendRuntime,
    withBackend,
} from '../../interactive/backendRegistry';
import { Arf } from '../../interactive/backends/arf';
import { ARF_METHOD_NOT_FOUND, ArfRpcError } from '../../interactive/arf';
import {
    INSPECTION_SELECTORS,
    InspectionError,
    inspectionFailure,
} from '../../interactive/backends/arfInspection';
import { SessBackend } from '../../interactive/backends/sessBackend';
import { claimControl } from '../agentClaim';

async function until(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
        if (Date.now() > deadline) {
            throw new Error('Timed out waiting for backend event');
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

class FakeBackend implements SessionBackend {
    readonly ownership = 'managed' as const;
    readonly capabilities = { inspection: true, interrupt: true, restart: true, stdin: true };
    listener?: (event: BackendEvent) => void;
    submissions: Submission[] = [];
    replies: { id: string; reply: ClientReply }[] = [];
    inputs: string[] = [];
    interrupts = 0;
    disposals = 0;
    dispatchResult: () => Promise<void> = () => Promise.resolve();
    inspectResult: (request: InspectionRequest) => Promise<unknown> = () =>
        Promise.resolve({ marker: 42 });
    startResult: () => Promise<void> = () => Promise.resolve();
    onEvent(listener: (event: BackendEvent) => void): () => void {
        this.listener = listener;
        return () => {
            this.listener = undefined;
        };
    }
    emit(event: BackendEvent): void {
        this.listener?.(event);
    }
    async start(): Promise<void> {
        await this.startResult();
        this.emit({
            type: 'ready',
            metadata: { rVersion: 'fake', rPath: '/fake/R', libraryPaths: ['/fake/library'] },
            capabilities: this.capabilities,
        });
    }
    /** The cancellation signal of the latest dispatch. */
    signal?: AbortSignal;
    jdvAddress?: string;
    setJdvRoute(_revision: number, address?: string): void {
        this.jdvAddress = address;
    }
    dispatch(submission: Submission, options?: DispatchOptions): Promise<void> {
        this.submissions.push(submission);
        this.signal = options?.signal;
        return this.dispatchResult();
    }
    inspect(request: InspectionRequest): Promise<unknown> {
        return this.inspectResult(request);
    }
    replyInput(reply: { value: string }): Promise<void> {
        this.inputs.push(reply.value);
        return Promise.resolve();
    }
    replyClientRequest(id: string, reply: ClientReply): Promise<void> {
        this.replies.push({ id, reply });
        return Promise.resolve();
    }
    interrupt(): Promise<void> {
        this.interrupts++;
        return Promise.resolve();
    }
    stopResult: () => Promise<void> = () => {
        this.emit({ type: 'exit', code: 0 });
        return Promise.resolve();
    };
    stop(): Promise<void> {
        return this.stopResult();
    }
    dispose(): Promise<void> {
        this.disposals++;
        return Promise.resolve();
    }
}

function fakeConfig(root: string): AgentConfig {
    return {
        id: randomUUID(),
        generation: randomUUID(),
        label: 'Fake runtime',
        directory: root,
        storage: path.join(root, 'session'),
        provider: 'r',
        backend: { kind: 'fake', options: {} },
        supervision: 'test',
        historyLimit: 50,
        maxOutputBytes: 1024 * 1024,
        maxJournalBytes: 16 * 1024 * 1024,
    };
}

suite('Interactive backend configuration', () => {
    test('normalizes legacy configs once and rejects unknown backend kinds', () => {
        const config = fakeConfig(os.tmpdir());
        const legacy: AgentConfig = {
            ...config,
            backend: undefined,
            provider: 'arf-existing',
            rPath: 'R',
            library: '/private/lib',
            resources: '/resources',
            arfEndpoint: '/arf.sock',
        };
        const descriptor = backendDescriptor({ ...legacy, arfSessionId: 'abc', arfPid: 4242 });
        assert.strictEqual(descriptor.options.ownership, 'adopted');
        const identified = withBackend(legacy, descriptor);
        assert.strictEqual(identified.arfSessionId, 'abc');
        assert.strictEqual(identified.arfPid, 4242);
        for (const identity of [{ arfSessionId: '' }, { arfPid: 0 }, { arfPid: 1.5 }]) {
            assert.throws(
                () => withBackend(legacy, backendDescriptor({ ...legacy, ...identity })),
                /Invalid arf session identity/,
            );
        }
        assert.strictEqual(descriptor.options.frontend, 'arf');
        const normalized = withBackend(legacy, descriptor);
        normalized.rPath = '/stale/legacy/R';
        assert.strictEqual(backendDescriptor(normalized).options.rPath, 'R');
        assert.throws(() => createBackend(config), /Unsupported Interactive backend/);
        assert.throws(() => backendDefinition('toString'), /Unsupported/);
        assert.throws(
            () =>
                backendDefinition('sess').preflight(
                    { ...descriptor, options: { ...descriptor.options, frontend: 'r' } },
                    legacy,
                ),
            /now requires arf/,
        );
    });
});

// A fake backend still uses the agent's real local transport.
suite('Interactive backend contract', function () {
    this.timeout(10000);
    let root: string,
        backend: FakeBackend,
        agent: SessionAgent,
        client: AgentClient,
        config: AgentConfig;
    let events: SessionEvent[];
    setup(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'r-backend-test-'));
        config = fakeConfig(root);
        backend = new FakeBackend();
        events = [];
        agent = new SessionAgent(config, () => backend);
        client = new AgentClient(await agent.start());
        await client.connect();
        client.on('event', (event: SessionEvent) => events.push(event));
        await client.subscribe(0);
    });
    teardown(async () => {
        client?.close();
        await agent?.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    async function submit(): Promise<string> {
        const id = randomUUID();
        await client.request('submit', { submission: { id, code: 'side_effect()' } });
        return id;
    }
    const record = (id: string): Promise<ExecutionRecord> => client.request('execution', { id });

    test('prepares and runs a backend with no R executable, sess library or bootstrap', async () => {
        fs.mkdirSync(path.join(root, 'extension', 'dist'), { recursive: true });
        fs.writeFileSync(
            path.join(root, 'extension', 'dist', 'interactive-agent.js'),
            '// test bundle',
        );
        const prepared = await prepareBackendRuntime(
            config,
            {
                extensionPath: path.join(root, 'extension'),
                root: path.join(root, 'cache'),
                log: () => assert.fail(),
            },
            {
                preflight: (descriptor) => descriptor,
                prepare: (descriptor) => Promise.resolve(descriptor),
                create: () => backend,
            },
        );
        assert.strictEqual(prepared.config.rPath, undefined);
        assert.strictEqual(prepared.config.library, undefined);
        assert.deepStrictEqual(fs.readdirSync(path.join(root, 'cache', 'runtimes')), [
            path.basename(prepared.agent),
        ]);
        client.close();
        await agent.close();
        backend = new FakeBackend();
        agent = new SessionAgent(prepared.config, () => backend);
        client = new AgentClient(await agent.start());
        await client.connect();
        assert.deepStrictEqual(await client.request('inspect', { method: 'workspace' }), {
            marker: 42,
        });
        const id = await submit();
        backend.emit({ type: 'started', executionId: id });
        backend.emit({ type: 'stream', executionId: id, text: 'hello', channel: 'stdout' });
        backend.emit({ type: 'finished', executionId: id, state: 'success' });
        assert.strictEqual((await record(id)).state, 'success');
        const snapshot = await client.snapshot();
        assert.strictEqual(snapshot.manifest.rPath, '/fake/R');
        assert.ok(snapshot.manifest.capabilities.restart);
        assert.ok(
            snapshot.events.some((event) => event.type === 'stream' && event.data.text === 'hello'),
        );
        await client.request('stop');
        assert.strictEqual((await client.snapshot()).manifest.status, 'exited');
    });
    test('coalesces workspace notifications and discards metadata invalidated during inspection', async () => {
        let calls = 0;
        let release!: (value: unknown) => void;
        backend.inspectResult = () => {
            calls++;
            return calls === 1
                ? new Promise((resolve) => {
                      release = resolve;
                  })
                : Promise.resolve({ revision: 2, globalenv: { latest: {} } });
        };
        for (let i = 0; i < 20; i++) {
            backend.emit({ type: 'workspaceChanged' });
        }
        await until(() => calls === 1);
        for (let i = 0; i < 20; i++) {
            backend.emit({ type: 'workspaceChanged' });
        }
        assert.strictEqual(calls, 1);
        release({ revision: 1, globalenv: { stale: {} } });
        await until(() =>
            events.some((event) => event.type === 'workspace' && event.data.revision === 2),
        );
        assert.strictEqual(calls, 2);
        assert.ok(!events.some((event) => event.type === 'workspace' && event.data.revision === 1));
        assert.deepStrictEqual(await client.request('inspect', { method: 'workspace' }), {
            revision: 2,
            globalenv: { latest: {} },
        });
    });

    test('unchanged workspace replies retain the complete cache without publishing another event', async () => {
        let calls = 0;
        const previous = (await client.snapshot()).workspace;
        const published = events.filter((event) => event.type === 'workspace').length;
        const invalidations = events.filter(
            (event) => event.type === 'workspaceInvalidated',
        ).length;
        backend.inspectResult = () => {
            calls++;
            return Promise.resolve({ revision: 1, unchanged: true });
        };
        for (let i = 0; i < 20; i++) {
            backend.emit({ type: 'workspaceChanged' });
        }
        await until(() => calls === 1);
        await until(
            () =>
                events.filter((event) => event.type === 'workspaceInvalidated').length ===
                invalidations + 1,
        );
        assert.deepStrictEqual((await client.snapshot()).workspace, previous);
        assert.strictEqual(events.filter((event) => event.type === 'workspace').length, published);
        assert.deepStrictEqual(
            events.find((event) => event.type === 'workspaceInvalidated')!.data,
            {},
        );
    });

    test('equal legacy workspace snapshots still invalidate expanded child values', async () => {
        const previous = (await client.snapshot()).workspace;
        const invalidations = events.filter(
            (event) => event.type === 'workspaceInvalidated',
        ).length;
        backend.inspectResult = () => Promise.resolve(previous);
        backend.emit({ type: 'workspaceChanged' });
        await until(
            () =>
                events.filter((event) => event.type === 'workspaceInvalidated').length ===
                invalidations + 1,
        );
        assert.deepStrictEqual((await client.snapshot()).workspace, previous);
    });

    test('manual workspace inspection invalidates children when metadata is unchanged', async () => {
        const previous = (await client.snapshot()).workspace;
        const published = events.filter((event) => event.type === 'workspace').length;
        const invalidations = events.filter(
            (event) => event.type === 'workspaceInvalidated',
        ).length;
        let calls = 0;
        backend.inspectResult = () => {
            calls++;
            return Promise.resolve({ revision: 1, unchanged: true });
        };
        assert.deepStrictEqual(await client.request('inspect', { method: 'workspace' }), previous);
        await until(
            () =>
                events.filter((event) => event.type === 'workspaceInvalidated').length ===
                invalidations + 1,
        );
        assert.strictEqual(calls, 1);
        assert.strictEqual(events.filter((event) => event.type === 'workspace').length, published);
    });

    test('a workspace that could not be written to the journal is published again by the next read', async () => {
        const latest = { revision: 2, globalenv: { after: {} } };
        let calls = 0;
        // Like R, reply unchanged when asked about the revision it has.
        backend.inspectResult = (request) => {
            calls++;
            return Promise.resolve(request.params?.revision === 2 ? { unchanged: true } : latest);
        };
        const journal = (agent as unknown as { journal: { append: (type: string) => unknown } })
            .journal;
        const append = journal.append.bind(journal);
        let failures = 0;
        journal.append = (type: string, ...rest: unknown[]) => {
            if (type === 'workspace' && failures++ === 0) {
                throw new Error('journal write failed');
            }
            return (append as (...args: unknown[]) => unknown)(type, ...rest);
        };
        const before = events.length;
        const published = () => events.slice(before).filter((event) => event.type === 'workspace');
        const previous = (await client.snapshot()).workspace;
        backend.emit({ type: 'workspaceChanged' });
        await until(() => calls === 1);
        // The cache keeps the last workspace that was published.
        assert.deepStrictEqual((await client.snapshot()).workspace, previous);
        assert.strictEqual(published().length, 0);
        backend.emit({ type: 'workspaceChanged' });
        await until(() => published().length > 0);
        assert.strictEqual(calls, 2);
        assert.deepStrictEqual(published()[0].data, latest);
        assert.deepStrictEqual((await client.snapshot()).workspace, latest);
    });

    const inspectionError = (kind: string) =>
        Object.assign(new Error(`Inspection ${kind}`), { name: 'InspectionError', kind });
    // A failure as the arf backend reports an error response with this code.
    const arfFailure = (code: number) =>
        inspectionFailure(new ArfRpcError(code, 'failed', undefined, {}), 'workspace', {
            queue: 2000,
            execution: 2000,
            transport: 9000,
        });

    // R never started these inspections: one waited too long to start, and
    // the others were not queued by the client or by arf.
    for (const [name, failure] of [
        ['timed out waiting to start', () => arfFailure(-32012)],
        ['not queued by the client', () => inspectionError('overloaded')],
        ['not queued by arf', () => arfFailure(-32011)],
    ] as const) {
        test(`a workspace inspection ${name} after an execution is retried without another demand`, async () => {
            const id = await submit();
            backend.emit({ type: 'started', executionId: id });
            let calls = 0;
            backend.inspectResult = () =>
                ++calls === 1
                    ? Promise.reject(failure())
                    : Promise.resolve({ revision: 7, globalenv: { after: {} } });
            backend.emit({ type: 'finished', executionId: id, state: 'success' });
            await until(() =>
                events.some((event) => event.type === 'workspace' && event.data.revision === 7),
            );
            assert.strictEqual(calls, 2);
            assert.deepStrictEqual((await client.snapshot()).workspace, {
                revision: 7,
                globalenv: { after: {} },
            });
        });
    }

    for (const [name, prepare, failure] of [
        ['an R error from the workspace inspection', () => {}, () => arfFailure(-32014)],
        [
            // The inspection may have forced a promise whose code would run again.
            'a workspace inspection interrupted at its deadline',
            () => {},
            () => arfFailure(-32019),
        ],
        [
            // An error arf does not name may come after R ran the inspection.
            'a workspace inspection arf rejected for another reason',
            () => {},
            () => arfFailure(-32099),
        ],
        [
            'an inspection that can keep running in R after it times out',
            (backend: FakeBackend) => {
                (backend.capabilities as Record<string, boolean>).inspectionDeadline = false;
            },
            () => inspectionError('queue_timeout'),
        ],
    ] as const) {
        test(`${name} is not retried without another demand`, async () => {
            prepare(backend);
            const id = await submit();
            backend.emit({ type: 'started', executionId: id });
            let calls = 0;
            backend.inspectResult = () => {
                calls++;
                return Promise.reject(failure());
            };
            backend.emit({ type: 'finished', executionId: id, state: 'success' });
            await until(() => calls === 1);
            // Longer than the first retry delay.
            await new Promise((resolve) => setTimeout(resolve, 800));
            assert.strictEqual(calls, 1);
        });
    }

    test('handles completion before transport acknowledgement and deduplicates submissions', async () => {
        let acknowledge!: () => void;
        backend.dispatchResult = () =>
            new Promise<void>((resolve) => {
                acknowledge = resolve;
            });
        const id = await submit();
        const next = await submit();
        backend.emit({ type: 'started', executionId: id });
        backend.emit({ type: 'started', executionId: id });
        backend.emit({ type: 'finished', executionId: id, state: 'success' });
        backend.emit({ type: 'finished', executionId: id, state: 'error' });
        assert.strictEqual((await record(id)).state, 'success');
        assert.strictEqual(backend.submissions.length, 1);
        backend.dispatchResult = () => Promise.resolve();
        acknowledge();
        await until(() => backend.submissions.length === 2);
        await client.request('submit', { submission: { id, code: 'side_effect()' } });
        assert.strictEqual(backend.submissions.length, 2);
        backend.emit({ type: 'started', executionId: 'stale-execution' });
        backend.emit({ type: 'finished', executionId: 'stale-execution', state: 'success' });
        backend.emit({ type: 'finished', executionId: next, state: 'success' });
        assert.strictEqual((await record(next)).state, 'success');
        await until(() =>
            events.some((event) => event.executionId === next && event.type === 'finished'),
        );
        assert.strictEqual(
            events.filter((event) => event.executionId === id && event.type === 'started').length,
            1,
        );
        assert.strictEqual(
            events.filter((event) => event.executionId === id && event.type === 'finished').length,
            1,
        );
    });
    test('keeps lost dispatch replies unknown until completion, never resubmits code', async () => {
        backend.dispatchResult = () => Promise.reject(new Error('Lost reply'));
        const id = await submit();
        await until(() => events.some((event) => event.type === 'uncertain'));
        assert.strictEqual((await record(id)).state, 'unknown');
        backend.emit({ type: 'finished', executionId: id, state: 'success' });
        assert.strictEqual((await record(id)).state, 'success');
        assert.strictEqual(backend.submissions.length, 1);
    });
    test('transport loss does not report process exit or dispatch queued work', async () => {
        const id = await submit(),
            queued = await submit();
        backend.emit({ type: 'unavailable', message: 'IPC disconnected' });
        assert.strictEqual((await client.snapshot()).manifest.status, 'unknown');
        assert.strictEqual((await record(id)).state, 'unknown');
        backend.emit({ type: 'finished', executionId: id, state: 'success' });
        assert.strictEqual((await client.snapshot()).manifest.status, 'unknown');
        assert.strictEqual(backend.submissions.length, 1);
        backend.emit({ type: 'exit' });
        assert.strictEqual((await record(queued)).state, 'cancelled');
        backend.emit({ type: 'unavailable', message: 'Socket closed after process exit' });
        backend.emit({ type: 'ready', metadata: {}, capabilities: {} });
        assert.strictEqual((await client.snapshot()).manifest.status, 'exited');
    });
    test('a refused Stop leaves the session, its queue and its current status unchanged', async () => {
        const running = await submit(),
            queued = await submit();
        backend.emit({ type: 'started', executionId: running });
        let refuse!: () => void;
        backend.stopResult = () =>
            new Promise<void>((_resolve, reject) => {
                refuse = () => reject(new StopRefusedError('End R in its terminal'));
            });
        const stop = assert.rejects(client.request('stop'), /End R in its terminal/);
        await until(() => refuse !== undefined);
        assert.strictEqual((await client.snapshot()).manifest.status, 'stopping');
        // The status that changes while stopping is the one restored.
        backend.emit({ type: 'finished', executionId: running, state: 'success' });
        assert.strictEqual((await client.snapshot()).manifest.status, 'stopping');
        assert.strictEqual(backend.submissions.length, 1);
        refuse();
        await stop;
        await until(() => backend.submissions.length === 2);
        assert.strictEqual(backend.submissions[1].id, queued);
        assert.strictEqual((await record(queued)).state, 'queued');
        assert.notStrictEqual((await client.snapshot()).manifest.status, 'stopping');
    });
    test('a refused Stop resumes a workspace refresh deferred while stopping', async () => {
        const running = await submit();
        backend.emit({ type: 'started', executionId: running });
        let inspections = 0;
        backend.inspectResult = () => {
            inspections++;
            return Promise.resolve({ marker: inspections });
        };
        let refuse!: () => void;
        backend.stopResult = () =>
            new Promise<void>((_resolve, reject) => {
                refuse = () => reject(new StopRefusedError('End R in its terminal'));
            });
        const stop = assert.rejects(client.request('stop'), /End R in its terminal/);
        await until(() => refuse !== undefined);
        backend.emit({ type: 'finished', executionId: running, state: 'success' });
        await new Promise((resolve) => setTimeout(resolve, 100));
        const before = inspections;
        refuse();
        await stop;
        await until(() => inspections > before);
    });
    test('an adopted session served by an older agent is not asked to stop', async () => {
        // An agent from an earlier extension version terminated an adopted arf
        // on Stop and does not advertise that it no longer does.
        const manifest = (agent as unknown as { manifest: SessionManifest }).manifest;
        manifest.ownership = 'adopted';
        manifest.provider = 'arf-existing';
        delete manifest.capabilities.adoptedStop;
        let stops = 0;
        backend.stopResult = () => {
            stops++;
            return Promise.resolve();
        };
        await assert.rejects(
            stopSession(manifest, client.clientId),
            /earlier version of the extension.*End R in the terminal/,
        );
        assert.strictEqual(stops, 0);
        manifest.capabilities.adoptedStop = true;
        backend.stopResult = () => {
            stops++;
            backend.emit({ type: 'exit', code: 0 });
            return Promise.resolve();
        };
        await stopSession(manifest, client.clientId);
        assert.strictEqual(stops, 1);
    });
    test('stops from a second connection without revoking its window control', async () => {
        let stops = 0;
        backend.stopResult = async () => {
            stops++;
            const heartbeat = await client.request<{ control: boolean }>('heartbeat');
            assert.strictEqual(heartbeat.control, true);
            assert.strictEqual(client.control, true);
            backend.emit({ type: 'exit', code: 0 });
        };
        await stopSession(client.manifest, client.clientId);
        assert.strictEqual(stops, 1);
    });

    test('overlapping Stop requests each receive the outcome of the one in flight', async () => {
        let refuse!: () => void;
        let stops = 0;
        backend.stopResult = () => {
            stops++;
            return new Promise<void>((_resolve, reject) => {
                refuse = () => reject(new StopRefusedError('End R in its terminal'));
            });
        };
        const first = assert.rejects(client.request('stop'), /End R in its terminal/);
        await until(() => refuse !== undefined);
        const second = assert.rejects(client.request('stop'), /End R in its terminal/);
        // The agent has received the second Stop once it answers a later request.
        await client.request('heartbeat');
        refuse();
        await Promise.all([first, second]);
        assert.strictEqual(stops, 1);
    });
    test('a refused Stop reads the workspace before it dispatches the next queued cell', async () => {
        const running = await submit(),
            queued = await submit();
        backend.emit({ type: 'started', executionId: running });
        const dispatchedAtInspection: number[] = [];
        backend.inspectResult = () => {
            dispatchedAtInspection.push(backend.submissions.length);
            return Promise.resolve({ marker: dispatchedAtInspection.length });
        };
        let refuse!: () => void;
        backend.stopResult = () =>
            new Promise<void>((_resolve, reject) => {
                refuse = () => reject(new StopRefusedError('End R in its terminal'));
            });
        const stop = assert.rejects(client.request('stop'), /End R in its terminal/);
        await until(() => refuse !== undefined);
        backend.emit({ type: 'finished', executionId: running, state: 'success' });
        // The refusal arrives after the completion has been handled.
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.strictEqual(dispatchedAtInspection.length, 0);
        refuse();
        await stop;
        await until(() => backend.submissions.length === 2);
        assert.strictEqual(backend.submissions[1].id, queued);
        assert.ok(dispatchedAtInspection.includes(1), JSON.stringify(dispatchedAtInspection));
    });
    test('an agent whose stopped runtime exits after every client left shuts down', async () => {
        backend.stopResult = () => Promise.reject(new Error('accepted but has not exited yet'));
        await assert.rejects(client.request('stop'), /has not exited yet/);
        client.close();
        await new Promise((resolve) => setTimeout(resolve, 50));
        backend.emit({ type: 'exit', code: 0 });
        await until(() => (agent as unknown as { stopped: boolean }).stopped);
    });
    test('a Stop that fails without refusing keeps stopping and cancels the queue', async () => {
        const running = await submit(),
            queued = await submit();
        backend.emit({ type: 'started', executionId: running });
        backend.stopResult = () => Promise.reject(new Error('accepted but has not exited yet'));
        await assert.rejects(client.request('stop'), /has not exited yet/);
        assert.strictEqual((await client.snapshot()).manifest.status, 'stopping');
        assert.strictEqual((await record(queued)).state, 'cancelled');
        backend.emit({ type: 'exit', code: 0 });
        assert.strictEqual((await client.snapshot()).manifest.status, 'exited');
        assert.strictEqual(backend.submissions.length, 1);
    });
    test('a later Stop reports that an accepted shutdown has not finished yet', async () => {
        let stops = 0;
        backend.stopResult = () => {
            stops++;
            return Promise.reject(new Error('accepted but has not exited yet'));
        };
        await assert.rejects(client.request('stop'), /has not exited yet/);
        await assert.rejects(client.request('stop'), /has not exited yet/);
        assert.strictEqual(stops, 1);
        backend.emit({ type: 'exit', code: 0 });
        await client.request('stop');
        assert.strictEqual(stops, 1);
    });
    test('a cell whose dispatch could not reach R stays queued and is sent once R is reached', async () => {
        let attempts = 0;
        backend.dispatchResult = () =>
            ++attempts === 1
                ? Promise.reject(new DispatchNotSentError('arf could not be reached'))
                : Promise.resolve();
        const id = await submit();
        await until(() => attempts === 1);
        assert.strictEqual((await record(id)).state, 'queued');
        assert.notStrictEqual((await client.snapshot()).manifest.status, 'unknown');
        await until(() => attempts === 2);
        assert.deepStrictEqual(
            backend.submissions.map((item) => item.id),
            [id, id],
        );
        backend.emit({ type: 'started', executionId: id });
        backend.emit({ type: 'finished', executionId: id, state: 'success' });
        assert.strictEqual((await record(id)).state, 'success');
    });
    test('a cell found unsent after Stop cancelled the queue is cancelled, not queued again', async () => {
        let fail!: () => void;
        backend.dispatchResult = () =>
            new Promise<void>((_resolve, reject) => {
                fail = () => reject(new DispatchNotSentError('arf could not be reached'));
            });
        const id = await submit();
        await until(() => fail !== undefined);
        backend.stopResult = () => Promise.reject(new Error('accepted but has not exited yet'));
        await assert.rejects(client.request('stop'), /has not exited yet/);
        fail();
        await until(() =>
            events.some((event) => event.executionId === id && event.type === 'finished'),
        );
        assert.strictEqual((await record(id)).state, 'cancelled');
        assert.strictEqual(backend.submissions.length, 1);
    });
    /** A dispatch that settles when the test decides. */
    function heldDispatch(): { settle(error?: Error): void } {
        let held: ((error?: Error) => void) | undefined;
        backend.dispatchResult = () =>
            new Promise<void>((resolve, reject) => {
                held = (error) => (error ? reject(error) : resolve());
            });
        return {
            settle: (error) => {
                assert.ok(held, 'no dispatch is in flight');
                held(error);
            },
        };
    }
    const finished = (id: string): boolean =>
        events.some((event) => event.executionId === id && event.type === 'finished');
    test('a cell cancelled while it was being sent, and found unsent, is not sent again', async () => {
        const dispatch = heldDispatch();
        const id = await submit();
        await until(() => backend.submissions.length === 1);
        await client.request('cancelQueued');
        dispatch.settle(new DispatchNotSentError('arf could not be reached'));
        await until(() => finished(id));
        assert.strictEqual((await record(id)).state, 'cancelled');
        // Longer than the first retry delay.
        await new Promise((resolve) => setTimeout(resolve, 800));
        assert.strictEqual(backend.submissions.length, 1);
    });
    for (const [name, outcome, state] of [
        ['found unsent', new DispatchNotSentError('arf could not be reached'), 'cancelled'],
        ['whose send is uncertain', new Error('Lost reply'), 'unknown'],
    ] as const) {
        test(`a cell that R exited while it was being sent, ${name}, is ${state}`, async () => {
            const dispatch = heldDispatch();
            const id = await submit();
            await until(() => backend.submissions.length === 1);
            backend.emit({ type: 'exit', code: 0 });
            assert.ok(!finished(id));
            dispatch.settle(outcome);
            await until(() => finished(id));
            assert.strictEqual((await record(id)).state, state);
            assert.strictEqual((await client.snapshot()).manifest.status, 'exited');
        });
    }
    test('an agent left by its last client after R exited records an unsent cell before closing', async () => {
        const dispatch = heldDispatch();
        const id = await submit();
        await until(() => backend.submissions.length === 1);
        backend.emit({ type: 'exit', code: 0 });
        await until(() => events.some((event) => event.type === 'exit'));
        client.close();
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.ok(!(agent as unknown as { stopped: boolean }).stopped);
        dispatch.settle(new DispatchNotSentError('arf could not be reached'));
        await until(() => (agent as unknown as { stopped: boolean }).stopped);
        const records = readExecutionRecords(path.join(config.storage, config.generation));
        assert.strictEqual(records.find((item) => item.id === id)?.state, 'cancelled');
    });
    test('Cancel Queued Cells cancels a dispatch that has not written its cell yet', async () => {
        const dispatch = heldDispatch();
        const id = await submit();
        await until(() => backend.submissions.length === 1);
        await client.request('cancelQueued');
        assert.ok(backend.signal?.aborted);
        // The backend checks the signal before it writes, and reports the cell unsent.
        dispatch.settle(new DispatchNotSentError('The code was cancelled before it was sent'));
        await until(() => finished(id));
        assert.strictEqual((await record(id)).state, 'cancelled');
    });
    test('Cancel Queued Cells after a cell was sent does not cancel a cell submitted later', async () => {
        const first = await submit();
        await until(
            () => !(agent as unknown as { dispatching: boolean }).dispatching && !!backend.signal,
        );
        // The cell was sent, and R has not reported that it started.
        await client.request('cancelQueued');
        const dispatch = heldDispatch();
        const second = await submit();
        backend.emit({ type: 'started', executionId: first });
        backend.emit({ type: 'finished', executionId: first, state: 'success' });
        await until(() => backend.submissions.length === 2);
        dispatch.settle(new DispatchNotSentError('arf could not be reached'));
        backend.dispatchResult = () => Promise.resolve();
        await until(() => backend.submissions.length === 3);
        assert.strictEqual(backend.submissions[2].id, second);
        assert.strictEqual((await record(second)).state, 'queued');
    });
    for (const [name, outcome, state] of [
        ['refused', () => Promise.reject(new StopRefusedError('End R in its terminal')), 'queued'],
        [
            'accepted',
            () => Promise.reject(new Error('accepted but has not exited yet')),
            'cancelled',
        ],
    ] as const) {
        test(`a cell being sent when Stop starts is held, and is ${state} once Stop is ${name}`, async () => {
            const dispatch = heldDispatch();
            const id = await submit();
            await until(() => backend.submissions.length === 1);
            let answer!: () => void;
            backend.stopResult = () =>
                new Promise<void>((resolve, reject) => {
                    answer = () => void outcome().then(resolve, reject);
                });
            const stop = client.request('stop').catch((error: unknown) => error);
            await until(() => answer !== undefined);
            assert.ok(backend.signal?.aborted);
            // The backend then finds the signal aborted before it writes.
            dispatch.settle(new DispatchNotSentError('The code was cancelled before it was sent'));
            await new Promise((resolve) => setTimeout(resolve, 50));
            assert.strictEqual((await record(id)).state, 'queued');
            backend.dispatchResult = () => Promise.resolve();
            answer();
            await stop;
            if (state === 'queued') {
                // The held cell runs once Stop is refused.
                await until(() => backend.submissions.length === 2);
                assert.strictEqual(backend.submissions[1].id, id);
            } else {
                await until(() => finished(id));
                assert.strictEqual((await record(id)).state, 'cancelled');
                assert.strictEqual(backend.submissions.length, 1);
            }
        });
    }
    test('late events of a cell sent as R exited settle the cell, and the session stays exited', async () => {
        const dispatch = heldDispatch();
        const id = await submit();
        await until(() => backend.submissions.length === 1);
        backend.emit({ type: 'exit', code: 0 });
        backend.emit({ type: 'started', executionId: id });
        assert.strictEqual((await client.snapshot()).manifest.status, 'exited');
        backend.emit({ type: 'finished', executionId: id, state: 'success' });
        dispatch.settle();
        await until(() => finished(id));
        assert.strictEqual((await record(id)).state, 'success');
        assert.strictEqual(
            (await client.request<{ status: string }>('heartbeat')).status,
            'exited',
        );
    });
    test('a cell that R exited while running is unknown, and its late completion keeps the session exited', async () => {
        const dispatch = heldDispatch();
        const id = await submit();
        await until(() => backend.submissions.length === 1);
        backend.emit({ type: 'started', executionId: id });
        backend.emit({ type: 'exit', code: 0 });
        backend.emit({ type: 'finished', executionId: id, state: 'success' });
        dispatch.settle();
        await until(() => finished(id));
        assert.strictEqual((await record(id)).state, 'unknown');
        assert.strictEqual(
            (await client.request<{ status: string }>('heartbeat')).status,
            'exited',
        );
    });
    test('a Stop whose R exits as a cell is sent leaves the session exited, not stopping', async () => {
        const dispatch = heldDispatch();
        const id = await submit();
        await until(() => backend.submissions.length === 1);
        backend.stopResult = () => {
            backend.emit({ type: 'exit', code: 0 });
            return Promise.resolve();
        };
        await client.request('stop');
        backend.emit({ type: 'started', executionId: id });
        dispatch.settle();
        await until(() => finished(id));
        assert.strictEqual((await client.snapshot()).manifest.status, 'exited');
        await client.request('stop');
    });
    test('a client that connects while the agent waits to close keeps it open', async () => {
        const dispatch = heldDispatch();
        await submit();
        await until(() => backend.submissions.length === 1);
        backend.emit({ type: 'exit', code: 0 });
        await until(() => events.some((event) => event.type === 'exit'));
        const next = new AgentClient(client.manifest);
        client.close();
        await new Promise((resolve) => setTimeout(resolve, 50));
        await next.connect();
        try {
            dispatch.settle(new DispatchNotSentError('arf could not be reached'));
            await new Promise((resolve) => setTimeout(resolve, 100));
            assert.ok(!(agent as unknown as { stopped: boolean }).stopped);
            assert.strictEqual((await next.snapshot()).manifest.status, 'exited');
        } finally {
            next.close();
        }
        await until(() => (agent as unknown as { stopped: boolean }).stopped);
    });
    test('a client that reconnects before the close deadline leaves the cell to its dispatch', async () => {
        const dispatch = heldDispatch();
        const id = await submit();
        await until(() => backend.submissions.length === 1);
        backend.emit({ type: 'exit', code: 0 });
        await until(() => events.some((event) => event.type === 'exit'));
        const next = new AgentClient(client.manifest);
        client.close();
        await new Promise((resolve) => setTimeout(resolve, 50));
        await next.connect();
        try {
            // Past the deadline for a dispatch to record whether its cell was sent.
            await new Promise((resolve) => setTimeout(resolve, 5200));
            dispatch.settle(new DispatchNotSentError('arf could not be reached'));
            await new Promise((resolve) => setTimeout(resolve, 100));
            assert.strictEqual(
                (await next.request<ExecutionRecord>('execution', { id })).state,
                'cancelled',
            );
        } finally {
            next.close();
        }
    });
    test('pushes the live lease address without persisting it', async () => {
        const firstAddress = '/tmp/first-jdv.sock';
        const nextAddress = '/tmp/next-jdv.sock';
        let released = 0;
        const next = new AgentClient(client.manifest, undefined, () =>
            Promise.resolve({
                address: nextAddress,
                dispose: () => {
                    released++;
                },
            }),
        );
        try {
            assert.strictEqual(await claimControl(client, { jdvAddress: firstAddress }), true);
            await next.connect();
            assert.strictEqual(next.control, false);
            assert.strictEqual(released, 1);
            const id = await submit();
            await until(() => backend.jdvAddress !== undefined);
            assert.strictEqual(backend.jdvAddress, firstAddress);

            // arf can still be opening its connection when ownership changes.
            assert.strictEqual(await next.claim(true), true);
            await until(() => !client.control);
            assert.strictEqual(backend.jdvAddress, nextAddress);
            const { manifest } = await next.snapshot();
            assert.ok(!JSON.stringify(manifest).includes(nextAddress));
            assert.ok(!JSON.stringify(await record(id)).includes(firstAddress));
            assert.ok(!JSON.stringify(await record(id)).includes(nextAddress));

            next.close();
            await until(() => backend.jdvAddress === undefined);
        } finally {
            next.close();
        }
    });

    test('sends jdv row-count hints live to the listener owner without journaling them', async () => {
        const address = '/tmp/hinted-jdv.sock';
        const observer = new AgentClient(client.manifest);
        const received: { client: string; params: Record<string, unknown> }[] = [];
        const observed: SessionEvent[] = [];
        client.on('hint', (_method: string, params: Record<string, unknown>) =>
            received.push({ client: 'controller', params }),
        );
        try {
            await observer.connect({ claim: false });
            observer.on('hint', (_method: string, params: Record<string, unknown>) =>
                received.push({ client: 'observer', params }),
            );
            observer.on('event', (event: SessionEvent) => observed.push(event));
            await observer.subscribe(0);
            assert.strictEqual(await claimControl(client, { jdvAddress: address }), true);
            const hint = { view: 'v1', generation: 1, nrow: 3 };
            // A hint for a listener the lease no longer names is dropped.
            backend.emit({
                type: 'notification',
                method: 'jdv/rowCount',
                params: { ...hint, address: '/tmp/previous-jdv.sock' },
            });
            backend.emit({
                type: 'notification',
                method: 'jdv/rowCount',
                params: { ...hint, address },
            });
            await until(() => received.length > 0);
            assert.deepStrictEqual(received, [
                { client: 'controller', params: { ...hint, address } },
            ]);
            const snapshot = await observer.snapshot();
            assert.ok(!JSON.stringify([observed, snapshot]).includes(address));
        } finally {
            observer.close();
        }
    });

    test('a client watched from creation keeps jdv hints and control loss that precede its view', async () => {
        const address = '/tmp/opening-jdv.sock';
        const opening = new AgentClient(client.manifest, undefined, () =>
            Promise.resolve({ address, dispose: () => undefined }),
        );
        const other = new AgentClient(client.manifest);
        const rowCounts: Record<string, unknown>[] = [];
        let disposed = 0;
        // As the Interactive manager does, watch the client before it connects
        // and claims: its notebook opens only afterwards.
        watchInteractiveJdvHost(opening, {
            rowCount: (params) => rowCounts.push(params),
            disposeHost: () => {
                disposed++;
            },
        });
        try {
            await opening.connect({ claim: false });
            assert.strictEqual(await opening.claim(true), true);
            const hint = { view: 'v1', generation: 1, nrow: 3, address };
            backend.emit({ type: 'notification', method: 'jdv/rowCount', params: hint });
            await until(() => rowCounts.length > 0);
            assert.deepStrictEqual(rowCounts, [hint]);
            await other.connect({ claim: false });
            assert.strictEqual(await claimControl(other, { force: true }), true);
            await until(() => disposed > 0);
            assert.strictEqual(opening.control, false);
            assert.strictEqual(disposed, 1);
        } finally {
            opening.close();
            other.close();
        }
    });

    test('asks an editor without lease revisions to reload instead of taking control', async () => {
        const address = '/tmp/current-jdv.sock';
        assert.strictEqual(await claimControl(client, { jdvAddress: address }), true);
        const legacy = new AgentClient(client.manifest);
        try {
            await legacy.connect({ claim: false });
            await assert.rejects(
                legacy.request('claim', { force: true, jdvAddress: '/tmp/legacy-jdv.sock' }),
                /Reload the window/,
            );
            assert.strictEqual(client.control, true);
            assert.strictEqual(backend.jdvAddress, address);
        } finally {
            legacy.close();
        }
    });

    test('shares control by client ID and publishes the last registered listener', async () => {
        const first = '/tmp/first-jdv.sock';
        const second = '/tmp/second-jdv.sock';
        const helper = new AgentClient(client.manifest, client.clientId);
        const other = new AgentClient(client.manifest);
        try {
            assert.strictEqual(await claimControl(client, { jdvAddress: first }), true);
            await helper.connect({ claim: false });
            assert.strictEqual(
                (await helper.request<{ control: boolean }>('heartbeat')).control,
                true,
            );
            assert.strictEqual(await helper.claim(), true);
            await submit();
            await until(() => backend.jdvAddress !== undefined);
            assert.strictEqual(backend.jdvAddress, first);
            assert.strictEqual(client.control, true);

            assert.strictEqual(await claimControl(helper, { jdvAddress: second }), true);
            assert.strictEqual(backend.jdvAddress, second);
            assert.strictEqual(client.control, true);
            await helper.request('detach');
            assert.strictEqual(
                (await client.request<{ control: boolean }>('heartbeat')).control,
                false,
            );
            assert.strictEqual(backend.jdvAddress, undefined);

            await client.claim();
            assert.strictEqual(await claimControl(helper, { jdvAddress: second }), true);
            helper.close();
            await until(() => backend.jdvAddress === undefined);
            assert.strictEqual(
                (await client.request<{ control: boolean }>('heartbeat')).control,
                true,
            );

            await helper.connect();
            await other.connect({ claim: false });
            assert.strictEqual(await other.claim(true), true);
            await until(() => !client.control && !helper.control);
            assert.strictEqual(backend.jdvAddress, undefined);
        } finally {
            helper.close();
            other.close();
        }
    });

    test('clears the jdv route when the lease expires without more client requests', async () => {
        const clock = sinon.useFakeTimers({
            toFake: ['Date', 'setTimeout', 'clearTimeout'],
            shouldClearNativeTimers: true,
        });
        try {
            const address = '/tmp/expires-jdv.sock';
            assert.strictEqual(await claimControl(client, { jdvAddress: address }), true);
            assert.strictEqual(backend.jdvAddress, address);
            await clock.tickAsync(60001);
            assert.strictEqual(backend.jdvAddress, undefined);
        } finally {
            clock.restore();
        }
        await until(() => !client.control);
    });

    for (const lossFirst of [true, false]) {
        test(`keeps the listener for the newest lease when control loss is delivered ${lossFirst ? 'before' : 'after'} claim success`, async () => {
            const otherAddress = '/tmp/other-jdv.sock';
            const candidateAddress = '/tmp/candidate-jdv.sock';
            let disposed = false;
            const dispose = () => {
                disposed = true;
            };
            const candidate = new AgentClient(client.manifest, undefined, () =>
                Promise.resolve({ address: candidateAddress, dispose }),
            );
            const other = new AgentClient(client.manifest);
            try {
                await candidate.connect();
                assert.strictEqual(await candidate.claim(true), true);
                disposed = false;
                let hadControl = candidate.control;
                candidate.on('activity', () => {
                    if (!candidate.claimingControl) {
                        disposeInteractiveJdvHostOnControlLoss(
                            hadControl,
                            candidate.control,
                            dispose,
                        );
                        hadControl = candidate.control;
                    }
                });
                await other.connect({ claim: false });
                await claimControl(candidate, { force: true, jdvAddress: '/tmp/old-jdv.sock' });
                const { socket } = candidate as unknown as { socket: net.Socket };
                socket.pause();
                const takeOther = () =>
                    claimControl(other, { force: true, jdvAddress: otherAddress });
                if (lossFirst) {
                    await takeOther();
                }
                const leaseAddress = () =>
                    (agent as unknown as { lease?: { jdv?: { address: string } } }).lease?.jdv
                        ?.address;
                const claim = candidate.claim(true);
                // The agent has processed the claim while A's replies are held.
                await until(() => leaseAddress() === candidateAddress);
                if (!lossFirst) {
                    await takeOther();
                }
                socket.resume();
                const claimed = await claim;
                if (lossFirst) {
                    assert.strictEqual(claimed, true);
                }
                await until(() => candidate.control === lossFirst && disposed === !lossFirst);
                assert.strictEqual(leaseAddress(), lossFirst ? candidateAddress : otherAddress);
            } finally {
                candidate.close();
                other.close();
            }
        });
    }

    test('a claim whose reply times out reconnects with a live jdv listener', async () => {
        const addresses: string[] = [];
        const disposed: string[] = [];
        const candidate = new AgentClient(client.manifest, undefined, () => {
            const address = `/tmp/candidate-${addresses.length}-jdv.sock`;
            addresses.push(address);
            return Promise.resolve({
                address,
                dispose: () => {
                    disposed.push(address);
                },
            });
        });
        const routes: (string | undefined)[] = [];
        const setJdvRoute = backend.setJdvRoute.bind(backend);
        backend.setJdvRoute = (revision, address) => {
            routes.push(address);
            setJdvRoute(revision, address);
        };
        try {
            await candidate.connect({ claim: false });
            const { socket } = candidate as unknown as { socket: net.Socket };
            socket.pause();
            const disconnected = new Promise((resolve) => candidate.once('disconnect', resolve));
            // The agent registers the listener, but its reply is not read in time.
            await assert.rejects(candidate.claim(true, 300), /timed out/);
            // The agent accepted the claim; only its reply was lost.
            assert.ok(routes.includes(addresses[0]));
            await disconnected;
            assert.deepStrictEqual(disposed, [addresses[0]]);
            await until(() => backend.jdvAddress === undefined);

            await candidate.connect();
            assert.strictEqual(candidate.control, true);
            assert.strictEqual(backend.jdvAddress, addresses[1]);
        } finally {
            candidate.close();
        }
    });

    test('observer requests and stale generations cannot invoke the backend', async () => {
        const observer = new AgentClient(client.manifest);
        await observer.connect();
        try {
            for (const method of ['submit', 'interrupt', 'stop', 'input', 'clientReply']) {
                await assert.rejects(observer.request(method), /observing/);
            }
            await assert.rejects(
                client.request('submit', {
                    generation: 'old',
                    submission: { id: randomUUID(), code: 'bad()' },
                }),
                /generation changed/,
            );
            assert.strictEqual(backend.submissions.length, 0);
            assert.strictEqual(backend.interrupts, 0);
        } finally {
            observer.close();
        }
    });
    test('observers read jdv handle pages but cannot open viewers or close handles', async () => {
        const requests: InspectionRequest[] = [];
        backend.inspectResult = (request) => {
            requests.push(request);
            return Promise.resolve({ json: '{}' });
        };
        const observer = new AgentClient(client.manifest);
        await observer.connect();
        try {
            for (const method of ['jdv_open_viewer', 'jdv_handle_close', 'workspace_view']) {
                await assert.rejects(
                    observer.request('inspect', { method, params: { handle_id: 'h1' } }),
                    /observing/,
                );
                // A method that only converts to an allowed name is not one.
                await assert.rejects(
                    observer.request('inspect', { method: [method], params: { handle_id: 'h1' } }),
                    /Unsupported inspection method/,
                );
            }
            await observer.request('inspect', {
                method: 'jdv_handle_request',
                params: { handle_id: 'h1', method: 'grid/rows', params: {} },
            });
            assert.deepStrictEqual(
                requests.map((request) => request.method),
                ['jdv_handle_request'],
            );
            await client.request('inspect', {
                method: 'jdv_handle_close',
                params: { handle_id: 'h1' },
            });
            assert.deepStrictEqual(
                requests.map((request) => request.method),
                ['jdv_handle_request', 'jdv_handle_close'],
            );
            // Only a viewer open lapses when control moves; reading does not.
            assert.strictEqual(requests[0].current, undefined);
            await client.request('inspect', { method: 'workspace_view', params: { name: 'x' } });
            assert.strictEqual(requests[2].current?.(), true);
        } finally {
            observer.close();
        }
    });
    test('releases jdv handles closed while R is busy before the next cell runs', async () => {
        const requests: InspectionRequest[] = [];
        backend.inspectResult = (request) => {
            requests.push(request);
            return Promise.resolve(true);
        };
        const running = await submit();
        backend.emit({ type: 'started', executionId: running });
        const closed = () => requests.filter((request) => request.method === 'jdv_handle_close');
        let closedAtDispatch: number | undefined;
        backend.dispatchResult = () => {
            closedAtDispatch = closed().length;
            return Promise.resolve();
        };
        const queued = await submit();
        // Reading a page still waits for R; only the release is accepted.
        await assert.rejects(
            client.request('inspect', {
                method: 'jdv_handle_request',
                params: { handle_id: 'h1', method: 'grid/rows', params: {} },
            }),
            /R is busy/,
        );
        assert.strictEqual(
            await client.request('inspect', {
                method: 'jdv_handle_close',
                params: { handle_id: 'h1' },
            }),
            true,
        );
        assert.deepStrictEqual(requests, []);
        backend.emit({ type: 'finished', executionId: running, state: 'success' });
        await until(() => backend.submissions.length === 2);
        assert.strictEqual(backend.submissions[1].id, queued);
        assert.deepStrictEqual(
            closed().map((request) => request.params),
            [{ handle_id: 'h1' }],
        );
        // The release reached R before the queued cell was sent.
        assert.strictEqual(closedAtDispatch, 1);
    });
    test('retries a failed release at the next opportunity and waits for each release', async () => {
        const closes: string[] = [];
        let failNext = true;
        let held: (() => void) | undefined;
        backend.inspectResult = (request) => {
            if (request.method !== 'jdv_handle_close') {
                return Promise.resolve({});
            }
            closes.push(String(request.params.handle_id));
            if (failNext) {
                failNext = false;
                return Promise.reject(new Error('socket timed out'));
            }
            return new Promise((resolve) => {
                held = () => resolve(true);
            });
        };
        const busy = async (): Promise<string> => {
            const id = await submit();
            await until(() => backend.submissions.some((submission) => submission.id === id));
            backend.emit({ type: 'started', executionId: id });
            return id;
        };
        const close = () =>
            client.request('inspect', { method: 'jdv_handle_close', params: { handle_id: 'h1' } });
        const running = await busy();
        assert.strictEqual(await close(), true);
        backend.emit({ type: 'finished', executionId: running, state: 'success' });
        await until(() => closes.length === 1);
        // The failed release is retried before the next cell, which waits until
        // R has answered it.
        const queued = await submit();
        await until(() => closes.length === 2);
        assert.deepStrictEqual(closes, ['h1', 'h1']);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.strictEqual(backend.submissions.length, 1);
        held!();
        await until(() => backend.submissions.length === 2);
        assert.strictEqual(backend.submissions[1].id, queued);
    });
    test('retries a failed release while R stays idle', async () => {
        let closes = 0;
        backend.inspectResult = (request) => {
            if (request.method !== 'jdv_handle_close') {
                return Promise.resolve({});
            }
            closes++;
            return closes === 1
                ? Promise.reject(new Error('socket timed out'))
                : Promise.resolve(true);
        };
        const running = await submit();
        await until(() => backend.submissions.length === 1);
        backend.emit({ type: 'started', executionId: running });
        assert.strictEqual(
            await client.request('inspect', {
                method: 'jdv_handle_close',
                params: { handle_id: 'h1' },
            }),
            true,
        );
        backend.emit({ type: 'finished', executionId: running, state: 'success' });
        await until(() => closes === 1);
        await until(() => closes === 2);
        // A release that succeeded is not sent again.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        assert.strictEqual(closes, 2);
    });
    test('expires runtime requests in replay and translates opaque reply IDs', async () => {
        backend.emit({ type: 'clientRequest', id: 'backend-opaque', method: 'choose', params: {} });
        await until(() => events.some((event) => event.type === 'clientRequest'));
        const event = events.find((event) => event.type === 'clientRequest')!;
        await client.request('clientReply', { id: event.data.id, result: 'yes' });
        assert.deepStrictEqual(backend.replies, [
            { id: 'backend-opaque', reply: { error: undefined, result: 'yes' } },
        ]);
        backend.emit({ type: 'clientRequest', id: 'expired', method: 'choose', params: {} });
        backend.emit({ type: 'clientRequestExpired', id: 'expired' });
        events = [];
        await client.subscribe(0);
        assert.ok(!events.some((event) => event.type === 'clientRequest'));
    });
    test('input identity is checked and interruption remains available after inspection failure', async () => {
        const id = await submit();
        backend.emit({ type: 'input', executionId: id, data: { inputId: 17, maxLength: 10 } });
        await assert.rejects(
            client.request('input', { id: 18, executionId: id, value: 'wrong' }),
            /no longer active/,
        );
        await client.request('input', { id: 17, executionId: id, value: 'ok' });
        assert.deepStrictEqual(backend.inputs, ['ok']);
        backend.emit({ type: 'finished', executionId: id, state: 'success' });
        backend.inspectResult = () => Promise.reject(new Error('Inspection timeout'));
        await assert.rejects(client.request('inspect', { method: 'hover' }), /Inspection timeout/);
        await client.request('interrupt');
        assert.strictEqual(backend.interrupts, 1);
    });
    test('startup failure disposes once, and late events cannot write a closed journal', async () => {
        const id = await submit();
        const stale = backend.listener!;
        await agent.close();
        await agent.close();
        assert.strictEqual(backend.disposals, 1);
        stale({ type: 'finished', executionId: id, state: 'success' });
        const failing = new FakeBackend();
        let fail: (() => void) | undefined;
        failing.startResult = () =>
            new Promise((_, reject) => {
                fail = () => reject(new Error('Partial start'));
            });
        config = { ...config, storage: path.join(root, 'failed') };
        agent = new SessionAgent(config, () => failing);
        const startup = assert.rejects(agent.start(), /Partial start/);
        await until(() => !!fail);
        const initial = readSessionManifest(config.storage, config.id, config.generation);
        assert.ok(initial && !initial.startupError);
        client.close();
        client = new AgentClient(initial);
        await client.connect();
        const disconnected = new Promise<void>((resolve) => client.once('disconnect', resolve));
        fail!();
        await disconnected;
        assert.strictEqual(
            readSessionManifest(config.storage, config.id, config.generation)?.startupError,
            'Partial start',
        );
        assert.strictEqual(readSessionManifest(config.storage, config.id, 'other'), undefined);
        await startup;
        assert.strictEqual(failing.disposals, 1);
    });
    test('retries transient Windows manifest rename locks during startup and recovers to idle', async function () {
        if (process.platform !== 'win32') {
            this.skip();
        }
        const storage = path.join(root, 'win-lock-recover');
        const lockedConfig: AgentConfig = { ...config, storage };
        const manifestFile = path.join(storage, 'manifest.json');
        const holdScript = [
            '$f = [System.IO.File]::Open($env:LOCK_PATH, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)',
            '[Console]::Out.WriteLine("LOCKED")',
            '[Console]::Out.Flush()',
            '[void][Console]::In.ReadLine()',
            '$f.Dispose()',
        ].join('; ');
        let holder: ReturnType<typeof spawn> | undefined;
        const lockedBackend = new FakeBackend();
        lockedBackend.startResult = async () => {
            holder = spawn(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', holdScript],
                { env: { ...process.env, LOCK_PATH: manifestFile } },
            );
            await new Promise<void>((resolve, reject) => {
                holder!.once('error', reject);
                holder!.stdout?.once('data', () => resolve());
                holder!.once('exit', (code) =>
                    reject(new Error(`Handle holder exited early with code ${String(code)}`)),
                );
            });
            setTimeout(() => {
                holder?.stdin?.end('\n');
            }, 120);
        };
        const lockedAgent = new SessionAgent(lockedConfig, () => lockedBackend);
        try {
            const started = await lockedAgent.start();
            assert.strictEqual(started.status, 'idle');
            assert.strictEqual(started.startupError, undefined);
            const saved = readSessionManifest(storage, lockedConfig.id, lockedConfig.generation);
            assert.strictEqual(saved?.status, 'idle');
            assert.strictEqual(saved?.startupError, undefined);
        } finally {
            holder?.stdin?.end('\n');
            if (holder && holder.exitCode === null) {
                await new Promise<void>((resolve) => holder!.once('exit', () => resolve()));
            }
            await lockedAgent.close();
        }
    });
    test('surfaces Windows manifest rename errors past the deadline and leaves the previous manifest intact', async function () {
        if (process.platform !== 'win32') {
            this.skip();
        }
        const storage = path.join(root, 'win-lock-timeout');
        const lockedConfig: AgentConfig = { ...config, storage };
        const manifestFile = path.join(storage, 'manifest.json');
        const holdScript = [
            '$f = [System.IO.File]::Open($env:LOCK_PATH, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)',
            '[Console]::Out.WriteLine("LOCKED")',
            '[Console]::Out.Flush()',
            '[void][Console]::In.ReadLine()',
            '$f.Dispose()',
        ].join('; ');
        let holder: ReturnType<typeof spawn> | undefined;
        let previousText = '';
        const lockedBackend = new FakeBackend();
        lockedBackend.startResult = async () => {
            previousText = fs.readFileSync(manifestFile, 'utf8');
            holder = spawn(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', holdScript],
                { env: { ...process.env, LOCK_PATH: manifestFile } },
            );
            await new Promise<void>((resolve, reject) => {
                holder!.once('error', reject);
                holder!.stdout?.once('data', () => resolve());
                holder!.once('exit', (code) =>
                    reject(new Error(`Handle holder exited early with code ${String(code)}`)),
                );
            });
        };
        const lockedAgent = new SessionAgent(lockedConfig, () => lockedBackend, {
            manifestWriter: { retryDelaysMs: [10, 20, 40] },
        });
        try {
            await assert.rejects(
                lockedAgent.start(),
                (error: NodeJS.ErrnoException) => error.code === 'EPERM',
            );
            assert.strictEqual(lockedBackend.disposals, 1);
            assert.strictEqual(fs.readFileSync(manifestFile, 'utf8'), previousText);
            const saved = readSessionManifest(storage, lockedConfig.id, lockedConfig.generation);
            assert.strictEqual(saved?.status, 'starting');
            assert.strictEqual(saved?.startupError, undefined);
            assert.deepStrictEqual(
                fs.readdirSync(storage).filter((name) => name.endsWith('.tmp')),
                [],
            );
        } finally {
            holder?.stdin?.end('\n');
            if (holder && holder.exitCode === null) {
                await new Promise<void>((resolve) => holder!.once('exit', () => resolve()));
            }
            await lockedAgent.close();
        }
    });
    test('recovers from an injected Windows EPERM on the final startup manifest rename', async () => {
        const storage = path.join(root, 'injected-eperm');
        const injectedConfig: AgentConfig = { ...config, storage };
        const injectedBackend = new FakeBackend();
        let renameCount = 0;
        let injected = false;
        const injectedAgent = new SessionAgent(injectedConfig, () => injectedBackend, {
            manifestWriter: {
                platform: 'win32',
                retryDelaysMs: [10, 20, 40],
                rename: (from, to) => {
                    renameCount++;
                    // Fail the final startup manifest rename once after the backend reports ready.
                    if (renameCount === 3 && !injected) {
                        injected = true;
                        const err = new Error(
                            'EPERM: operation not permitted',
                        ) as NodeJS.ErrnoException;
                        err.code = 'EPERM';
                        throw err;
                    }
                    fs.renameSync(from, to);
                },
            },
        });
        try {
            const started = await injectedAgent.start();
            assert.ok(injected);
            assert.strictEqual(started.status, 'idle');
            assert.strictEqual(started.startupError, undefined);
            assert.strictEqual(injectedBackend.disposals, 0);
            const saved = readSessionManifest(
                storage,
                injectedConfig.id,
                injectedConfig.generation,
            );
            assert.strictEqual(saved?.status, 'idle');
            assert.strictEqual(saved?.startupError, undefined);
        } finally {
            await injectedAgent.close();
        }
    });
    test('disposing an arf adapter cancels its pending evaluation without another one', async () => {
        let dispatched!: () => void;
        const received = new Promise<void>((resolve) => {
            dispatched = resolve;
        });
        let evaluations = 0;
        const server = createServer((request, response) => {
            let body = '';
            request.on('data', (chunk: Buffer) => {
                body += chunk.toString();
            });
            request.on('end', () => {
                const message = JSON.parse(body) as { method: string; params: { code?: string } };
                if (message.method === 'evaluate') {
                    evaluations++;
                    if (message.params.code !== 'bootstrap') {
                        dispatched();
                        return;
                    }
                }
                response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'ok' } }));
            });
        });
        // arf serves attach (newline-delimited JSON) and HTTP on one endpoint.
        const listener = net.createServer((socket) => {
            socket.once('data', (chunk: Buffer) => {
                if (chunk[0] === '{'.charCodeAt(0)) {
                    const attach = JSON.parse(chunk.toString().split('\n')[0]) as { id: number };
                    // An adopted session evaluates on its attach connection,
                    // which receives the dispatch and does not answer it.
                    socket.on('data', (data: Buffer) => {
                        for (const line of data.toString().split('\n').filter(Boolean)) {
                            const message = JSON.parse(line) as {
                                id: number;
                                method: string;
                                params: { code?: string };
                            };
                            if (message.method !== 'evaluate') {
                                continue;
                            }
                            evaluations++;
                            if (message.params.code === 'bootstrap') {
                                socket.write(
                                    JSON.stringify({
                                        jsonrpc: '2.0',
                                        id: message.id,
                                        result: { status: 'ok' },
                                    }) + '\n',
                                );
                            } else {
                                dispatched();
                            }
                        }
                    });
                    socket.write(
                        JSON.stringify({
                            jsonrpc: '2.0',
                            id: attach.id,
                            result: {
                                connection_id: 1,
                                api_version: 1,
                                capabilities: ['events', 'call_execution_timeout'],
                                session_id: 'fake',
                                session: {
                                    arf_version: '0.7.2-rc.1',
                                    capabilities: ['call_execution_timeout'],
                                },
                            },
                        }) + '\n',
                    );
                } else {
                    socket.pause();
                    socket.unshift(chunk);
                    server.emit('connection', socket);
                    socket.resume();
                }
            });
            socket.on('error', () => undefined);
        });
        const endpoint = localEndpoint(root, 'arf.sock');
        await new Promise<void>((resolve) => listener.listen(endpoint, resolve));
        const adapter = new Arf(
            'unused',
            root,
            endpoint,
            true,
            () => undefined,
            'token',
            () => undefined,
        );
        try {
            await adapter.start({});
            await adapter.bootstrap('bootstrap');
            const pending = adapter.dispatch({ id: randomUUID(), code: 'side_effect()' });
            const rejected = assert.rejects(pending, /aborted/i);
            await received;
            await adapter.dispose();
            await rejected;
            assert.strictEqual(evaluations, 2);
        } finally {
            await adapter.dispose();
            server.closeAllConnections();
            await new Promise<void>((resolve) => listener.close(() => resolve()));
        }
    });
});

(process.platform === 'win32' ? suite.skip : suite)('Interactive inspection routing', function () {
    this.timeout(10000);
    let root: string;
    let endpoints = 0;
    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'r-inspection-routing-'));
    });
    teardown(() => fs.rmSync(root, { recursive: true, force: true }));

    /**
     * An arf that serves attach and handler calls on the attach connection and
     * evaluate over HTTP, as the real one does on one endpoint.
     */
    async function fakeAttachedArf(
        handlerApi: Record<string, unknown>,
        sessionMetadata?: () => unknown,
        answer?: (method: string) => Record<string, unknown> | undefined,
        /** The PID that attach reports, as the arf process serving the socket. */
        pid: () => number | undefined = () => process.pid,
    ): Promise<{
        endpoint: string;
        calls: Record<string, unknown>[];
        /** Methods requested over HTTP and, prefixed with `attach:`, over attach connections. */
        methods: string[];
        /** The code of each evaluate request on an attach connection. */
        evaluated: string[];
        /**
         * Serve another arf from now on, as a socket path reused by a new
         * session would. Open connections close unless `keepConnections`.
         */
        replace(sessionId: string, keepConnections?: boolean): void;
        /** How many connections have been opened. */
        connections(): number;
        /**
         * Restart IPC at a new socket path, as `:ipc stop` and `:ipc start`
         * do, keeping the session ID; returns the new path.
         */
        move(): Promise<string>;
        close(): Promise<void>;
    }> {
        const calls: Record<string, unknown>[] = [];
        const methods: string[] = [];
        const evaluated: string[] = [];
        let sessionId = 'fake';
        const http = createServer((request, response) => {
            let body = '';
            request.on('data', (chunk: Buffer) => {
                body += chunk.toString();
            });
            request.on('end', () => {
                const { id, method } = JSON.parse(body) as { id: number; method: string };
                methods.push(method);
                const result = method === 'session' ? sessionMetadata?.() : { status: 'ok' };
                response.end(
                    JSON.stringify({ jsonrpc: '2.0', id, ...(answer?.(method) ?? { result }) }),
                );
            });
        });
        const sockets = new Set<net.Socket>();
        let accepted = 0;
        const listener = net.createServer((socket) => {
            accepted++;
            sockets.add(socket);
            socket.on('error', () => undefined);
            socket.once('data', (chunk: Buffer) => {
                if (chunk[0] !== '{'.charCodeAt(0)) {
                    socket.pause();
                    socket.unshift(chunk);
                    http.emit('connection', socket);
                    socket.resume();
                    return;
                }
                const reply = (message: Record<string, unknown>): void => {
                    if (message.method === 'attach') {
                        socket.write(
                            JSON.stringify({
                                jsonrpc: '2.0',
                                id: message.id,
                                result: {
                                    connection_id: 1,
                                    api_version: 1,
                                    capabilities: ['events', 'call_execution_timeout'],
                                    session_id: sessionId,
                                    session: {
                                        arf_version: '0.7.2',
                                        capabilities: ['call_execution_timeout'],
                                        handler_api: handlerApi,
                                        pid: pid(),
                                    },
                                },
                            }) + '\n',
                        );
                    } else if (message.method === 'call') {
                        calls.push(message.params as Record<string, unknown>);
                        socket.write(
                            JSON.stringify({
                                jsonrpc: '2.0',
                                id: message.id,
                                result: {
                                    value: JSON.stringify({ version: 1, result: { str: 'fake' } }),
                                    stdout: '',
                                    stderr: '',
                                    execution_id: 1,
                                },
                            }) + '\n',
                        );
                    } else {
                        const method = String(message.method);
                        methods.push(`attach:${method}`);
                        if (method === 'evaluate') {
                            evaluated.push(
                                String((message.params as Record<string, unknown>).code),
                            );
                        }
                        const result =
                            method === 'session' ? sessionMetadata?.() : { status: 'ok' };
                        socket.write(
                            JSON.stringify({
                                jsonrpc: '2.0',
                                id: message.id,
                                ...(answer?.(method) ?? { result }),
                            }) + '\n',
                        );
                    }
                };
                let buffer = '';
                const read = (data: Buffer): void => {
                    buffer += data.toString();
                    let newline: number;
                    while ((newline = buffer.indexOf('\n')) >= 0) {
                        reply(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>);
                        buffer = buffer.slice(newline + 1);
                    }
                };
                read(chunk);
                socket.on('data', read);
            });
        });
        // macOS limits Unix socket paths to 104 bytes, and its temporary
        // directory is already long.
        const endpoint = path.join(root, `arf-${++endpoints}.sock`);
        await new Promise<void>((resolve) => listener.listen(endpoint, resolve));
        return {
            endpoint,
            calls,
            methods,
            evaluated,
            replace: (id, keepConnections = false) => {
                sessionId = id;
                if (!keepConnections) {
                    sockets.forEach((socket) => socket.destroy());
                }
            },
            connections: () => accepted,
            move: async () => {
                sockets.forEach((socket) => socket.destroy());
                await new Promise<void>((resolve) => listener.close(() => resolve()));
                const moved = path.join(root, `arf-${++endpoints}.sock`);
                await new Promise<void>((resolve) => listener.listen(moved, resolve));
                return moved;
            },
            close: async () => {
                sockets.forEach((socket) => socket.destroy());
                http.closeAllConnections();
                await new Promise<void>((resolve) => listener.close(() => resolve()));
            },
        };
    }

    async function adopt(
        handlerApi: Record<string, unknown>,
        sessionMetadata?: () => unknown,
        answer?: (method: string) => Record<string, unknown> | undefined,
    ): Promise<{
        adapter: Arf;
        arf: Awaited<ReturnType<typeof fakeAttachedArf>>;
        calls: Record<string, unknown>[];
        methods: string[];
        evaluated: string[];
        close(): Promise<void>;
    }> {
        const arf = await fakeAttachedArf(handlerApi, sessionMetadata, answer);
        const adapter = new Arf(
            'unused',
            root,
            arf.endpoint,
            true,
            () => undefined,
            'token',
            () => undefined,
        );
        await adapter.start({});
        await adapter.bootstrap('bootstrap');
        return {
            adapter,
            arf,
            calls: arf.calls,
            methods: arf.methods,
            evaluated: arf.evaluated,
            close: async () => {
                await adapter.dispose();
                await arf.close();
            },
        };
    }

    test('a jdv startup check stops applying once arf replaces the session', async () => {
        const session = await adopt({}, undefined, (method) =>
            method === 'evaluate' ? { result: { status: 'ok', stdout: 'TRUE' } } : undefined,
        );
        try {
            const { install, detached } = await session.adapter.startupCheck('check()');
            assert.strictEqual(install, true);
            assert.strictEqual(detached.aborted, false);
            // arf :restart keeps the PID, replaces the session and closes the attach connection.
            session.arf.replace('restarted arf');
            await new Promise<void>((resolve) =>
                detached.addEventListener('abort', () => resolve(), { once: true }),
            );
        } finally {
            await session.close();
        }
    });

    test('reads the active R environment after an adopted arf becomes available', async () => {
        let requests = 0;
        const session = await adopt({}, () =>
            ++requests === 1
                ? { r: null, r_unavailable_reason: 'R is busy evaluating another expression' }
                : { r_home: '/target', r: { lib_paths: ['/project', '/personal'] } },
        );
        try {
            assert.deepStrictEqual(await session.adapter.rEnvironment(), {
                rHome: '/target',
                libraryPaths: ['/project', '/personal'],
            });
            assert.strictEqual(requests, 2);
        } finally {
            await session.close();
        }
    });

    test('rejects malformed R library metadata without retrying', async () => {
        let requests = 0;
        const session = await adopt({}, () => ({
            r: { lib_paths: ++requests === 1 ? [42] : ['/unexpected'] },
        }));
        try {
            await assert.rejects(session.adapter.rEnvironment(), /library paths/i);
            assert.strictEqual(requests, 1);
        } finally {
            await session.close();
        }
    });

    test('an adopted arf with every selector locked runs inspection as a handler call', async () => {
        const session = await adopt({ state: 'locked', handlers: [...INSPECTION_SELECTORS] });
        try {
            assert.ok(session.adapter.callsInspection());
            assert.deepStrictEqual(
                await session.adapter.inspect({
                    method: 'hover',
                    params: { expr: 'x' },
                    timeout: 2000,
                }),
                { str: 'fake' },
            );
            assert.strictEqual(session.calls.length, 1);
            const { queue_timeout_ms: queue, ...sent } = session.calls[0];
            assert.deepStrictEqual(sent, {
                handler: 'vscode-r.inspect.json/hover',
                args: '{"expr":"x"}',
                execution_timeout_ms: 2000,
            });
            // What is left of the wait to start, measured from the request, so
            // it can be less than the timeout by the time the call is sent.
            assert.ok(
                Number.isInteger(queue) && Number(queue) > 0 && Number(queue) <= 2000,
                String(queue),
            );
        } finally {
            await session.close();
        }
    });

    test('an adopted arf without the locked selectors keeps the socket and says so', async () => {
        for (const handlerApi of [
            { state: 'unexposed', handlers: [] },
            { state: 'locked', handlers: INSPECTION_SELECTORS.slice(1) },
            { state: 'revoked', handlers: [...INSPECTION_SELECTORS] },
        ]) {
            const session = await adopt(handlerApi);
            try {
                assert.ok(!session.adapter.callsInspection(), JSON.stringify(handlerApi));
            } finally {
                await session.close();
            }
        }
    });

    test('a managed arf that does not publish every selector fails to start', async () => {
        let adapter: Arf | undefined;
        const arf = await fakeAttachedArf(
            { state: 'locked', handlers: INSPECTION_SELECTORS.slice(1) },
            undefined,
            undefined,
            () => adapter && childPid(adapter),
        );
        // Stands in for `arf headless --json`: it reports the fake's endpoint.
        const command = path.join(root, 'arf');
        fs.writeFileSync(
            command,
            `#!/bin/sh\necho '{"pid":'$$',"socket_path":${JSON.stringify(arf.endpoint)}}'\nexec sleep 30\n`,
            { mode: 0o755 },
        );
        adapter = managedArf(command);
        try {
            await assert.rejects(
                adapter.start({}),
                /did not publish the R Interactive inspection handlers/,
            );
        } finally {
            await adapter.dispose();
            await arf.close();
        }
    });

    /** Stands in for `arf headless --json`, reporting `endpoint` after `delay` seconds. */
    function managedArfScript(trap: string, endpoint: string, delay = 0): string {
        const command = path.join(root, 'arf');
        fs.writeFileSync(
            command,
            `#!/bin/sh\n${trap}\nsleep ${delay}\necho '{"pid":'$$',"socket_path":${JSON.stringify(endpoint)}}'\nwhile :; do sleep 0.1; done\n`,
            { mode: 0o755 },
        );
        return command;
    }
    const managedArf = (command: string): Arf =>
        new Arf(
            command,
            root,
            undefined,
            false,
            () => undefined,
            'token',
            () => undefined,
        );
    const childPid = (adapter: Arf): number | undefined =>
        (adapter.process as unknown as { pid?: number }).pid;

    for (const [name, exits] of [
        ['ends on SIGTERM', true],
        ['is killed after the grace period when it ignores SIGTERM', false],
    ] as const) {
        test(`disposing a managed arf whose IPC cannot be reached ${name}`, async function () {
            if (process.platform === 'win32') {
                this.skip();
            }
            const marker = path.join(root, 'terminated');
            const command = managedArfScript(
                `trap 'echo > ${JSON.stringify(marker)}${exits ? '; exit 0' : ''}' TERM`,
                path.join(root, 'gone.sock'),
            );
            const adapter = managedArf(command);
            try {
                await assert.rejects(adapter.start({}));
                const pid = childPid(adapter);
                assert.ok(pid);
                const started = Date.now();
                await adapter.dispose();
                const elapsed = Date.now() - started;
                assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
                assert.ok(fs.existsSync(marker), 'SIGTERM was not sent');
                if (exits) {
                    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
                } else {
                    assert.ok(elapsed >= 2500, `killed after only ${elapsed} ms`);
                }
            } finally {
                await adapter.dispose();
            }
        });
    }
    test('disposing a managed arf that is still starting asks its IPC once it is ready', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const endpoint = path.join(root, 'late.sock');
        let connections = 0;
        const server = net.createServer((socket) => {
            connections++;
            socket.destroy();
        });
        await new Promise<void>((resolve) => server.listen(endpoint, resolve));
        const adapter = managedArf(managedArfScript(`trap 'exit 0' TERM`, endpoint, 0.3));
        try {
            const starting = adapter.start({});
            void starting.catch(() => undefined);
            assert.ok(childPid(adapter));
            await adapter.dispose();
            await assert.rejects(starting);
            assert.ok(connections > 0, 'the endpoint reported during dispose was not tried');
        } finally {
            await adapter.dispose();
            await new Promise((resolve) => server.close(resolve));
        }
    });

    test('a managed arf is not attached through a socket that another arf serves', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        // The fake reports the test's PID, not that of the started process.
        const arf = await fakeAttachedArf({ state: 'locked', handlers: [...INSPECTION_SELECTORS] });
        const adapter = managedArf(managedArfScript(`trap 'exit 0' TERM`, arf.endpoint));
        try {
            await assert.rejects(adapter.start({}), /belongs to a different session/);
            await adapter.dispose();
            assert.strictEqual((adapter as unknown as { sessionId?: string }).sessionId, undefined);
            assert.ok(!arf.methods.includes('attach:shutdown'), arf.methods.join(', '));
        } finally {
            await adapter.dispose();
            await arf.close();
        }
    });
    /**
     * A configured executable that runs the arf stand-in `inner` as its child
     * and waits for it; the stand-in records its PID in `inner.pid`.
     */
    function launcherScript(inner: string): { command: string; pidFile: string } {
        const command = path.join(root, 'launcher');
        const pidFile = path.join(root, 'inner.pid');
        fs.writeFileSync(command, `#!/bin/sh\n${JSON.stringify(inner)} &\nwait\n`, {
            mode: 0o755,
        });
        return { command, pidFile };
    }
    const innerPid = (pidFile: string): number | undefined =>
        fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : undefined;
    function killStandIn(pidFile: string): void {
        const pid = innerPid(pidFile);
        try {
            if (pid) {
                process.kill(pid, 'SIGKILL');
            }
        } catch {
            // It has already exited.
        }
    }
    test('an executable that starts arf as another process is refused, and its disposal is unconfirmed', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const inner = path.join(root, 'inner');
        const { command, pidFile } = launcherScript(inner);
        fs.writeFileSync(
            inner,
            `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\necho '{"pid":'$$',"socket_path":${JSON.stringify(path.join(root, 'gone.sock'))}}'\nwhile :; do sleep 0.1; done\n`,
            { mode: 0o755 },
        );
        const adapter = managedArf(command);
        try {
            await assert.rejects(adapter.start({}), /replaces itself with arf using exec/);
            // Its exit cannot be confirmed, so the backend keeps its runtime files.
            await assert.rejects(adapter.dispose(), /may still be running/);
        } finally {
            killStandIn(pidFile);
        }
    });
    test('a managed backend keeps its runtime files while the exit of R is unconfirmed', async () => {
        const backend = sessBackend('managed');
        const internals = backend as unknown as {
            runtime: string;
            frontend: { dispose(): Promise<void> };
        };
        const marker = path.join(internals.runtime, 'in-use');
        fs.writeFileSync(marker, '');
        internals.frontend.dispose = () =>
            Promise.reject(new Error('Managed arf has not exited after forced termination'));
        try {
            await assert.rejects(backend.dispose(), /has not exited/);
            assert.ok(fs.existsSync(marker), 'the runtime files were removed');
        } finally {
            fs.rmSync(internals.runtime, { recursive: true, force: true });
        }
    });

    function sessBackend(ownership: 'managed' | 'adopted'): SessBackend {
        return new SessBackend(
            {
                id: 'id',
                generation: 'generation',
                label: 'Routing',
                directory: root,
                storage: root,
                provider: ownership === 'managed' ? 'arf' : 'arf-existing',
                supervision: 'test',
                historyLimit: 50,
                maxOutputBytes: 1024,
                maxJournalBytes: 1024,
            },
            {
                frontend: 'arf',
                ownership,
                rPath: 'R',
                library: path.join(root, 'library'),
                resources: path.join(root, 'resources'),
                plotBackend: 'standard',
            },
        );
    }

    test('inspection goes to arf handler calls when available and to the socket otherwise', async () => {
        const requests: unknown[] = [];
        for (const [ownership, calls] of [
            ['managed', true],
            ['adopted', true],
            ['adopted', false],
        ] as const) {
            const backend = sessBackend(ownership);
            try {
                (backend as unknown as { frontend: unknown }).frontend = {
                    callsInspection: () => calls,
                    inspect: (request: unknown) => {
                        requests.push(request);
                        return Promise.resolve('call');
                    },
                    dispose: () => undefined,
                };
                if (calls) {
                    assert.strictEqual(
                        await backend.inspect({ method: 'workspace', params: {} }),
                        'call',
                    );
                } else {
                    // The socket bridge is not connected here, so it rejects.
                    await assert.rejects(
                        backend.inspect({ method: 'workspace', params: {} }),
                        /R session is disconnected/,
                    );
                }
            } finally {
                await backend.dispose();
            }
        }
        assert.strictEqual(requests.length, 2);
    });

    test('viewer opens over arf wait for the jdv route within their start deadline', async () => {
        const requests: InspectionRequest[] = [];
        let route: { promise: Promise<void>; resolve(): void } | undefined;
        const backend = sessBackend('managed');
        const internals = backend as unknown as { frontend: unknown; bridge: unknown };
        const bridge = internals.bridge as { dispose(): void };
        internals.frontend = {
            callsInspection: () => true,
            inspect: (request: InspectionRequest) => {
                requests.push(request);
                return Promise.resolve('opened');
            },
            dispose: () => undefined,
        };
        let routeAccepted = true;
        internals.bridge = {
            pendingJdvRoute: () => route?.promise,
            jdvRouteApplied: () => route === undefined && routeAccepted,
            workspaceJdvRoute: () => ({ revision: 7, address: 'viewer-address' }),
            request: (method: InspectionRequest['method']) => {
                requests.push({ method, params: {} });
                return Promise.resolve('opened');
            },
            dispose: () => bridge.dispose(),
        };
        const pendingRoute = () => {
            let resolve!: () => void;
            const promise = new Promise<void>((done) => (resolve = done));
            route = {
                promise,
                resolve: () => {
                    route = undefined;
                    resolve();
                },
            };
            return route;
        };
        try {
            for (const method of ['workspace_view', 'jdv_open_viewer'] as const) {
                const applied = pendingRoute();
                const opened = backend.inspect({ method, params: {}, timeout: 1000 });
                await new Promise((resolve) => setTimeout(resolve, 50));
                assert.strictEqual(requests.length, 0, method);
                applied.resolve();
                assert.strictEqual(await opened, 'opened');
                const sent = requests.pop()!;
                assert.strictEqual(sent.method, method);
                if (method === 'workspace_view') {
                    assert.deepStrictEqual(sent.params, {
                        jdv_revision: 7,
                        jdv_address: 'viewer-address',
                    });
                }
                if (method !== 'jdv_open_viewer') {
                    // arf gets only what is left of the start deadline.
                    assert.ok(sent.startBy !== undefined && sent.startBy - Date.now() < 1000);
                }
            }

            // A route acknowledged after the deadline does not open a late viewer.
            pendingRoute();
            await assert.rejects(
                backend.inspect({ method: 'workspace_view', params: {}, timeout: 100 }),
                (error: unknown) =>
                    error instanceof InspectionError && error.kind === 'queue_timeout',
            );
            route!.resolve();

            // Nor does a request whose window lost control while it waited.
            let current = true;
            const applied = pendingRoute();
            const moved = backend.inspect({
                method: 'workspace_view',
                params: {},
                timeout: 1000,
                current: () => current,
            });
            current = false;
            applied.resolve();
            await assert.rejects(moved, /Control of the session changed/);
            assert.strictEqual(requests.length, 0);

            // A route that R rejected leaves the previous one in place, so no
            // viewer opens, even over the sess socket.
            routeAccepted = false;
            await assert.rejects(
                backend.inspect({ method: 'jdv_open_viewer', params: {}, timeout: 1000 }),
                /has not applied the current jdv viewer route/,
            );
            assert.strictEqual(requests.length, 0);
            routeAccepted = true;

            // Other inspections do not wait for the route.
            pendingRoute();
            assert.strictEqual(
                await backend.inspect({ method: 'workspace', params: {} }),
                'opened',
            );
            route!.resolve();
        } finally {
            await backend.dispose();
        }
    });

    test('a Workspace View that times out over the sess socket says it may still open', async () => {
        const backend = sessBackend('managed');
        const internals = backend as unknown as { frontend: unknown; bridge: unknown };
        const bridge = internals.bridge as { dispose(): void };
        // An adopted arf without published handlers sends inspections over the socket.
        internals.frontend = { callsInspection: () => false, dispose: () => undefined };
        internals.bridge = {
            pendingJdvRoute: () => undefined,
            jdvRouteApplied: () => true,
            workspaceJdvRoute: () => undefined,
            request: () => Promise.reject(new SessRequestTimeoutError()),
            dispose: () => bridge.dispose(),
        };
        try {
            await assert.rejects(
                backend.inspect({ method: 'workspace_view', params: {}, timeout: 100 }),
                (error: unknown) =>
                    error instanceof Error && error.message === WORKSPACE_VIEW_LATE_MESSAGE,
            );
            await assert.rejects(
                backend.inspect({ method: 'workspace', params: {} }),
                SessRequestTimeoutError,
            );
        } finally {
            await backend.dispose();
        }
    });

    /** Stands in for the adopted R process, which Stop must never terminate. */
    async function standIn(): Promise<{ pid: number; alive(): boolean; end(): void }> {
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
            stdio: 'ignore',
        });
        await new Promise<void>((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
        });
        return {
            pid: child.pid!,
            alive: () => child.exitCode === null && child.signalCode === null,
            end: () => child.kill('SIGKILL'),
        };
    }
    test('an adopted arf that rejects shutdown refuses Stop and keeps running', async () => {
        const runtime = await standIn();
        let session: Awaited<ReturnType<typeof adopt>> | undefined;
        try {
            session = await adopt({}, undefined, (method) =>
                method === 'shutdown'
                    ? { error: { code: ARF_METHOD_NOT_FOUND, message: 'Method not found' } }
                    : undefined,
            );
            session.adapter.process.setPid(runtime.pid);
            await assert.rejects(
                session.adapter.stop(),
                (error: unknown) =>
                    error instanceof StopRefusedError &&
                    /terminal that started arf/.test(error.message),
            );
            await assert.rejects(session.adapter.stop(true), StopRefusedError);
            assert.strictEqual(
                session.methods.filter((method) => method === 'attach:shutdown').length,
                1,
            );
            assert.ok(runtime.alive());
            // The same connection still evaluates after the refusal.
            await session.adapter.dispatch({ id: randomUUID(), code: 'still_running()' });
            assert.ok(runtime.alive());
        } finally {
            runtime.end();
            await session?.close();
        }
    });
    test('Stop does not shut down another arf that now serves the adopted socket path', async () => {
        const runtime = await standIn();
        let session: Awaited<ReturnType<typeof adopt>> | undefined;
        try {
            session = await adopt({});
            session.adapter.process.setPid(runtime.pid);
            session.arf.replace('another arf');
            await assert.rejects(
                session.adapter.stop(),
                (error: unknown) =>
                    error instanceof StopRefusedError && /different session/.test(error.message),
            );
            assert.ok(!session.methods.includes('attach:shutdown'));
            assert.ok(runtime.alive());
            // Code queued behind the refused Stop is not sent to the other arf,
            // so the agent keeps it queued.
            const evaluations = session.methods.filter((method) => method === 'evaluate').length;
            await assert.rejects(
                session.adapter.dispatch({ id: randomUUID(), code: 'queued()' }),
                (error: unknown) =>
                    error instanceof DispatchNotSentError &&
                    /different session/.test(error.message),
            );
            assert.strictEqual(
                session.methods.filter((method) => method === 'evaluate').length,
                evaluations,
            );
        } finally {
            runtime.end();
            await session?.close();
        }
    });
    test('code is sent after a Stop refused for another session only once arf is verified again', async () => {
        const runtime = await standIn();
        let session: Awaited<ReturnType<typeof adopt>> | undefined;
        try {
            session = await adopt({});
            session.adapter.process.setPid(runtime.pid);
            const evaluations = (): number =>
                session!.methods.filter((method) => method.endsWith('evaluate')).length;
            // The attach connection to the adopted arf stays open.
            session.arf.replace('another arf', true);
            await assert.rejects(session.adapter.stop(), StopRefusedError);
            const before = evaluations();
            await assert.rejects(
                session.adapter.dispatch({ id: randomUUID(), code: 'queued()' }),
                (error: unknown) =>
                    error instanceof DispatchNotSentError &&
                    /different session/.test(error.message),
            );
            assert.strictEqual(evaluations(), before);
            session.arf.replace('fake', true);
            await session.adapter.dispatch({ id: randomUUID(), code: 'queued()' });
            assert.strictEqual(evaluations(), before + 1);
            assert.strictEqual(session.methods.at(-1), 'attach:evaluate');
        } finally {
            runtime.end();
            await session?.close();
        }
    });
    test('code cancelled while arf is being reached again is not sent', async () => {
        const session = await adopt({});
        try {
            const evaluations = (): number =>
                session.methods.filter((method) => method.endsWith('evaluate')).length;
            // The connection closes, and the next dispatch attaches again.
            session.arf.replace('fake');
            const attach = (): { closed?: Error } | undefined =>
                (session.adapter as unknown as { attach?: { closed?: Error } }).attach;
            for (let i = 0; !attach()?.closed; i++) {
                assert.ok(i < 200, 'the attach connection did not close');
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
            const before = evaluations();
            const cancel = new AbortController();
            const dispatch = session.adapter.dispatch(
                { id: randomUUID(), code: 'cancelled()' },
                cancel.signal,
            );
            // Cancelled while the attach handshake is in progress, which succeeds.
            cancel.abort();
            await assert.rejects(dispatch, DispatchNotSentError);
            assert.ok(!attach()?.closed);
            assert.strictEqual(evaluations(), before);
        } finally {
            await session.close();
        }
    });
    test('waits for the latest jdv route before writing to arf and resends on sess reconnect', async () => {
        let execution = 0;
        const session = await adopt({}, undefined, (method) =>
            method === 'evaluate'
                ? { result: { status: 'ok', execution_id: ++execution } }
                : undefined,
        );
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-jdv-route-'));
        let disconnected = false;
        const bridge = new SessBridge(
            directory,
            'route-test',
            (event) => {
                disconnected ||= event.type === 'unavailable';
            },
            () => {},
            () => {},
        );
        const sockets: net.Socket[] = [];
        const attach = () => {
            const socket = net.createConnection(bridge.endpoint);
            sockets.push(socket);
            const messages: Record<string, unknown>[] = [];
            const parser = new JsonLines((message) => messages.push(message));
            socket.on('data', (chunk: Buffer) => parser.push(chunk));
            const send = (message: Record<string, unknown>) =>
                socket.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
            send({
                id: 'attach',
                method: 'attach',
                params: {
                    protocol_version: SESS_PROTOCOL_VERSION,
                    interactive_token: 'route-test',
                    session_id: 'r',
                },
            });
            return {
                socket,
                messages,
                ack: (request: Record<string, unknown>) => send({ id: request.id, result: true }),
            };
        };
        const evaluations = () =>
            session.methods.filter((method) => method.endsWith('evaluate')).length;
        try {
            await bridge.start();
            bridge.setJdvRoute(1, '/tmp/first.sock');
            const r = attach();
            await until(() => r.messages.length === 2);
            assert.deepStrictEqual(r.messages[1]?.params, {
                revision: 1,
                address: '/tmp/first.sock',
            });
            const before = evaluations();
            let checkedRoute = 0;
            const route = (retry = false) => ({
                pending: (signal?: AbortSignal) => {
                    checkedRoute++;
                    return bridge.pendingJdvRoute(signal, retry);
                },
                revision: () => bridge.jdvRouteRevision(),
            });
            const queued = randomUUID();
            const submitted = session.adapter.dispatch(
                { id: queued, code: 'queued()' },
                undefined,
                route(),
            );
            await until(() => checkedRoute === 1);
            bridge.setJdvRoute(2, '/tmp/second.sock');
            await until(() => r.messages.length === 3);
            r.ack(r.messages[1]);
            await until(() => checkedRoute === 2);
            assert.strictEqual(evaluations(), before);
            r.ack(r.messages[2]);
            await submitted;
            session.adapter.finished(queued);
            assert.strictEqual(evaluations(), before + 1);
            assert.match(session.evaluated.at(-1)!, /, jdv_revision=2\)$/);

            // A route that R rejects does not hold code back: the code carries
            // the revision, so R does not open a viewer at an older route.
            bridge.setJdvRoute(3, '/tmp/rejected.sock');
            await until(() => r.messages.length === 4);
            r.socket.write(
                JSON.stringify({
                    jsonrpc: '2.0',
                    id: r.messages[3].id,
                    error: { code: -32000, message: 'Invalid jdv listener address' },
                }) + '\n',
            );
            const next = randomUUID();
            await session.adapter.dispatch({ id: next, code: 'next()' }, undefined, route());
            session.adapter.finished(next);
            assert.strictEqual(evaluations(), before + 2);
            assert.match(session.evaluated.at(-1)!, /, jdv_revision=3\)$/);
            assert.strictEqual(bridge.jdvRouteApplied(), false);
            // The next dispatch tries the failed route once more.
            const retried = session.adapter.dispatch(
                { id: randomUUID(), code: 'retried()' },
                undefined,
                route(true),
            );
            await until(() => r.messages.length === 5);
            assert.deepStrictEqual(r.messages[4]?.params, {
                revision: 3,
                address: '/tmp/rejected.sock',
            });
            r.ack(r.messages[4]);
            await retried;
            assert.strictEqual(bridge.jdvRouteApplied(), true);

            bridge.setJdvRoute(4);
            await until(() => r.messages.length === 6);
            assert.deepStrictEqual(r.messages[5]?.params, { revision: 4 });
            r.ack(r.messages[5]);
            await bridge.pendingJdvRoute();
            r.socket.destroy();
            await until(() => disconnected);
            const reconnected = attach();
            await until(() => reconnected.messages.length === 2);
            assert.deepStrictEqual(reconnected.messages[1]?.params, { revision: 4 });
            reconnected.ack(reconnected.messages[1]);
            await bridge.pendingJdvRoute();
        } finally {
            for (const socket of sockets) {
                socket.destroy();
            }
            bridge.dispose();
            fs.rmSync(directory, { recursive: true, force: true });
            await session.close();
        }
    });

    test('an adopted execution is interrupted on the connection that started it', async () => {
        const session = await adopt({}, undefined, (method) =>
            method === 'evaluate' ? { result: { status: 'ok', execution_id: 7 } } : undefined,
        );
        try {
            // Another arf now serves the socket path, but the attach
            // connection still reaches the adopted one.
            session.arf.replace('another arf', true);
            await session.adapter.dispatch({ id: randomUUID(), code: 'running()' });
            await session.adapter.interrupt();
            assert.strictEqual(session.methods.at(-1), 'attach:interrupt');
            assert.ok(!session.methods.includes('interrupt'));
        } finally {
            await session.close();
        }
    });
    test('queued code reaches an adopted session at the socket path it lists after its IPC restarts', async () => {
        const arf = await fakeAttachedArf({});
        // The arf CLI: Node runs `ipc` from the directory where the session
        // was listed, which need not be R's working directory, nor exist.
        const adapter = new Arf(
            process.execPath,
            path.join(root, 'removed R working directory'),
            arf.endpoint,
            true,
            () => undefined,
            'token',
            () => undefined,
            { sessionId: 'fake', pid: process.pid },
            root,
        );
        try {
            await adapter.start({});
            await adapter.bootstrap('bootstrap');
            const moved = await arf.move();
            // As after `:ipc stop`, the adapter has seen its connection close.
            const attach = (): { closed?: Error } | undefined =>
                (adapter as unknown as { attach?: { closed?: Error } }).attach;
            for (let i = 0; !attach()?.closed; i++) {
                assert.ok(i < 200, 'the attach connection did not close');
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
            fs.writeFileSync(
                path.join(root, 'ipc'),
                `console.log(JSON.stringify({ sessions: [{ pid: ${process.pid}, socket_path: ${JSON.stringify(moved)} }] }));`,
            );
            await adapter.dispatch({ id: randomUUID(), code: 'after_restart()' });
            assert.strictEqual(arf.methods.at(-1), 'attach:evaluate');
        } finally {
            await adapter.dispose();
            await arf.close();
        }
    });
    for (const [name, recorded, own] of [
        [
            'a custom registry the agent does not have',
            { ARF_IPC_SESSIONS_DIR: 'listed-registry' },
            {},
        ],
        [
            'the default registry while the agent has a custom one',
            {},
            { ARF_IPC_SESSIONS_DIR: 'stale-registry' },
        ],
        [
            'a default registry in another cache directory than the agent has',
            { XDG_CACHE_HOME: 'listed-cache' },
            { XDG_CACHE_HOME: 'agent-cache' },
        ],
    ] as const) {
        test(`queued code is found again after an IPC restart in ${name}`, async () => {
            const arf = await fakeAttachedArf({});
            const names = ['ARF_IPC_SESSIONS_DIR', 'XDG_CACHE_HOME'] as const;
            const previous = names.map((variable) => process.env[variable]);
            // As in an agent that tmux started with its server's environment.
            const ownValues: Partial<Record<(typeof names)[number], string>> = own;
            for (const variable of names) {
                const value = ownValues[variable];
                if (value === undefined) {
                    delete process.env[variable];
                } else {
                    process.env[variable] = path.join(root, value);
                }
            }
            const registry = Object.fromEntries(
                Object.entries(recorded).map(([variable, value]) => [
                    variable,
                    path.join(root, value),
                ]),
            );
            const adapter = new Arf(
                process.execPath,
                root,
                arf.endpoint,
                true,
                () => undefined,
                'token',
                () => undefined,
                { sessionId: 'fake', pid: process.pid },
                root,
                registry,
            );
            try {
                await adapter.start({});
                await adapter.bootstrap('bootstrap');
                const moved = await arf.move();
                const attach = (): { closed?: Error } | undefined =>
                    (adapter as unknown as { attach?: { closed?: Error } }).attach;
                for (let i = 0; !attach()?.closed; i++) {
                    assert.ok(i < 200, 'the attach connection did not close');
                    await new Promise((resolve) => setTimeout(resolve, 5));
                }
                // The CLI lists the session only from the registry that listed it.
                fs.writeFileSync(
                    path.join(root, 'ipc'),
                    `const registry = ${JSON.stringify(registry)};
const listed = ${JSON.stringify(names)}.every((name) => process.env[name] === registry[name]);
console.log(JSON.stringify({ sessions: listed ? [{ pid: ${process.pid}, socket_path: ${JSON.stringify(moved)} }] : [] }));`,
                );
                await adapter.dispatch({ id: randomUUID(), code: 'after_restart()' });
                assert.strictEqual(arf.methods.at(-1), 'attach:evaluate');
            } finally {
                names.forEach((variable, i) => {
                    const value = previous[i];
                    if (value === undefined) {
                        delete process.env[variable];
                    } else {
                        process.env[variable] = value;
                    }
                });
                await adapter.dispose();
                await arf.close();
            }
        });
    }
    test('Stop reaches an adopted session at the socket path it lists after its IPC restarts', async () => {
        const runtime = await standIn();
        const arf = await fakeAttachedArf({}, undefined, (method) =>
            method === 'shutdown'
                ? { error: { code: ARF_METHOD_NOT_FOUND, message: 'Method not found' } }
                : undefined,
        );
        // The arf CLI: Node runs `ipc` from the directory where the session was listed.
        const adapter = new Arf(
            process.execPath,
            root,
            arf.endpoint,
            true,
            () => undefined,
            'token',
            () => undefined,
            { sessionId: 'fake', pid: process.pid },
        );
        try {
            await adapter.start({});
            await adapter.bootstrap('bootstrap');
            adapter.process.setPid(runtime.pid);
            const moved = await arf.move();
            const attach = (): { closed?: Error } | undefined =>
                (adapter as unknown as { attach?: { closed?: Error } }).attach;
            for (let i = 0; !attach()?.closed; i++) {
                assert.ok(i < 200, 'the attach connection did not close');
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
            fs.writeFileSync(
                path.join(root, 'ipc'),
                `console.log(JSON.stringify({ sessions: [{ pid: ${process.pid}, socket_path: ${JSON.stringify(moved)} }] }));`,
            );
            // The terminal arf at the new path declines shutdown, so it was asked.
            await assert.rejects(adapter.stop(), /terminal that started arf/);
            assert.ok(arf.methods.includes('attach:shutdown'));
            // Stop used its own connection; dispatch still owns reattaching.
            assert.ok(attach()?.closed);
            assert.ok(runtime.alive());
        } finally {
            runtime.end();
            await adapter.dispose();
            await arf.close();
        }
    });
    test('Stop that can neither reach nor find a moved session is refused within its client timeout', async function () {
        this.timeout(30000);
        const runtime = await standIn();
        const arf = await fakeAttachedArf({});
        const adapter = new Arf(
            process.execPath,
            root,
            arf.endpoint,
            true,
            () => undefined,
            'token',
            () => undefined,
            { sessionId: 'fake', pid: process.pid },
        );
        // The old path accepts connections but never answers.
        const held = new Set<net.Socket>();
        const silent = net.createServer((socket) => held.add(socket));
        try {
            await adapter.start({});
            await adapter.bootstrap('bootstrap');
            adapter.process.setPid(runtime.pid);
            await arf.move();
            const attach = (): { closed?: Error } | undefined =>
                (adapter as unknown as { attach?: { closed?: Error } }).attach;
            for (let i = 0; !attach()?.closed; i++) {
                assert.ok(i < 200, 'the attach connection did not close');
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
            await new Promise<void>((resolve) => silent.listen(arf.endpoint, resolve));
            // Listing does not finish either.
            fs.writeFileSync(path.join(root, 'ipc'), 'setTimeout(() => {}, 60000);');
            const started = Date.now();
            await assert.rejects(adapter.stop(), StopRefusedError);
            const elapsed = Date.now() - started;
            assert.ok(elapsed < STOP_REQUEST_TIMEOUT_MS - 10000, `took ${elapsed} ms`);
        } finally {
            runtime.end();
            await adapter.dispose();
            held.forEach((socket) => socket.destroy());
            await new Promise<void>((resolve) => silent.close(() => resolve()));
            await arf.close();
        }
    });
    test('an adopted session evaluates on the verified attach connection, not on its socket path', async () => {
        const session = await adopt({});
        try {
            const connections = session.arf.connections();
            const http = session.methods.filter((method) => method === 'evaluate').length;
            // Another arf now serves the socket path, but the attach
            // connection still reaches the adopted one.
            session.arf.replace('another arf', true);
            await session.adapter.dispatch({ id: randomUUID(), code: 'adopted()' });
            assert.strictEqual(session.methods.at(-1), 'attach:evaluate');
            assert.strictEqual(
                session.methods.filter((method) => method === 'evaluate').length,
                http,
            );
            assert.strictEqual(session.arf.connections(), connections);
        } finally {
            await session.close();
        }
    });
    test('Stop that cannot reach arf is refused, as nothing was sent', async () => {
        const runtime = await standIn();
        let session: Awaited<ReturnType<typeof adopt>> | undefined;
        try {
            session = await adopt({});
            session.adapter.process.setPid(runtime.pid);
            // As after `:ipc stop`: R keeps running without an IPC server.
            await session.arf.close();
            await assert.rejects(session.adapter.stop(), StopRefusedError);
            assert.ok(runtime.alive());
        } finally {
            runtime.end();
            await session?.close();
        }
    });
    test('an adopted arf that answers shutdown with another error refuses Stop', async () => {
        const runtime = await standIn();
        let session: Awaited<ReturnType<typeof adopt>> | undefined;
        try {
            session = await adopt({}, undefined, (method) =>
                method === 'shutdown'
                    ? { error: { code: -32000, message: 'shutdown is not allowed' } }
                    : undefined,
            );
            session.adapter.process.setPid(runtime.pid);
            await assert.rejects(session.adapter.stop(), /did not accept.*not allowed/);
            assert.ok(runtime.alive());
        } finally {
            runtime.end();
            await session?.close();
        }
    });
    test('an adopted arf that accepts shutdown but stays alive is not killed, and its later exit is reported', async function () {
        this.timeout(15000);
        const runtime = await standIn();
        const exits: BackendEvent[] = [];
        const arf = await fakeAttachedArf({}).catch((error: unknown) => {
            runtime.end();
            throw error;
        });
        const adapter = new Arf(
            'unused',
            root,
            arf.endpoint,
            true,
            (event) => {
                if (event.type === 'exit') {
                    exits.push(event);
                }
            },
            'token',
            () => undefined,
        );
        try {
            await adapter.start({});
            await adapter.bootstrap('bootstrap');
            adapter.process.setPid(runtime.pid);
            await assert.rejects(
                adapter.stop(),
                /accepted the shutdown request but has not exited/,
            );
            assert.ok(runtime.alive());
            assert.strictEqual(exits.length, 0);
            runtime.end();
            const deadline = Date.now() + 5000;
            while (!exits.length && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            assert.strictEqual(exits.length, 1);
        } finally {
            runtime.end();
            await adapter.dispose();
            await arf.close();
        }
    });
    test('the bootstrap is not evaluated in an arf that replaced the attached one', async () => {
        const arf = await fakeAttachedArf({});
        const adapter = new Arf(
            'unused',
            root,
            arf.endpoint,
            true,
            () => undefined,
            'token',
            () => undefined,
            { sessionId: 'fake' },
        );
        try {
            await adapter.start({});
            // The attach succeeded; then arf is restarted on the same path.
            arf.replace('restarted arf');
            // The closed attach cannot reach the new arf, and reattaching finds another session.
            await assert.rejects(adapter.bootstrap('bootstrap'));
            assert.ok(!arf.methods.includes('evaluate'));
            assert.ok(!arf.methods.includes('attach:evaluate'));
        } finally {
            await adapter.dispose();
            await arf.close();
        }
    });
    test('an adopted endpoint that now serves another arf fails to start, before any bootstrap', async () => {
        const arf = await fakeAttachedArf({});
        try {
            for (const expected of [
                { sessionId: 'other' },
                { sessionId: 'fake', pid: 4242 },
                { pid: 4242 },
            ]) {
                const adapter = new Arf(
                    'unused',
                    root,
                    arf.endpoint,
                    true,
                    () => undefined,
                    'token',
                    () => undefined,
                    expected,
                );
                try {
                    await assert.rejects(adapter.start({}), /belongs to a different session/);
                } finally {
                    await adapter.dispose();
                }
            }
            const adapter = new Arf(
                'unused',
                root,
                arf.endpoint,
                true,
                () => undefined,
                'token',
                () => undefined,
                { sessionId: 'fake' },
            );
            try {
                await adapter.start({});
            } finally {
                await adapter.dispose();
            }
        } finally {
            await arf.close();
        }
    });
    test('only a managed session promises interruptible inspection before it is ready', () => {
        assert.strictEqual(sessBackend('managed').capabilities.inspectionDeadline, true);
        assert.strictEqual(sessBackend('adopted').capabilities.inspectionDeadline, false);
    });
});
