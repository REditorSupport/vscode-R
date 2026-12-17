import * as assert from 'assert';
import { setImmediate } from 'timers/promises';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { BrowserSession } from '../../web/session';
import type { WebRConsoleResult } from '../../webr/console';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function cell(code: string): vscode.NotebookCell {
    return { document: { isClosed: false, getText: () => code } } as vscode.NotebookCell;
}

suite('Browser webR interruption', () => {
    const sandbox = sinon.createSandbox();
    let session: BrowserSession;

    function fixture(supportsInterrupt = true, ready = Promise.resolve()) {
        const end = sandbox.spy();
        const clearOutput = sandbox.stub().resolves();
        const controller = {
            createNotebookCellExecution: () => ({ start() {}, end, clearOutput }),
        } as unknown as vscode.NotebookController;
        const execute = sandbox.stub<[string], Promise<WebRConsoleResult>>().resolves('success');
        const interrupt = sandbox.stub().resolves();
        const runner = {
            executing: false,
            async execute(code: string) {
                this.executing = true;
                try {
                    return await execute(code);
                } finally {
                    this.executing = false;
                }
            },
            interrupt,
            close() {},
        };
        session = new BrowserSession(
            controller,
            vscode.Uri.file(__dirname),
            {} as vscode.NotebookDocument,
            () => {},
            () => {},
            () => {},
            () => Promise.resolve(),
        );
        const worker = { console: runner, ready };
        Object.assign(session, { supportsInterrupt, worker });
        const warning = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        const restart = sandbox.spy();
        return { execute, interrupt, clearOutput, end, warning, restart, worker };
    }

    teardown(() => {
        session.dispose();
        sandbox.restore();
    });

    test('Run All stops on interrupt and a new batch can reuse the worker', async () => {
        const { execute, interrupt, end, restart } = fixture();
        const running = deferred<WebRConsoleResult>();
        execute.onFirstCall().returns(running.promise);
        const batch = session.runCells([cell('repeat {}'), cell('unwanted <- 1')]);
        await setImmediate();
        await session.interrupt(restart);
        sinon.assert.calledOnce(interrupt);
        running.resolve('interrupted');
        await batch;
        sinon.assert.calledOnceWithExactly(execute, 'repeat {}');
        sinon.assert.calledOnceWithMatch(end, false);
        await session.runCells([cell('1 + 1')]);
        sinon.assert.calledTwice(execute);
        sinon.assert.calledWithExactly(execute, '1 + 1');
        assert.strictEqual(end.lastCall.args[0], true);
        sinon.assert.notCalled(restart);
    });

    test('a console interruption stops the batch while an ordinary R error does not', async () => {
        const { execute } = fixture();
        execute.onFirstCall().resolves('error');
        execute.onSecondCall().resolves('interrupted');
        await session.runCells([cell('stop()'), cell('interrupt'), cell('unwanted <- 1')]);
        assert.deepStrictEqual(execute.args, [['stop()'], ['interrupt']]);
    });

    for (const { stage, supportsInterrupt } of [
        { stage: 'clearing output', supportsInterrupt: true },
        { stage: 'starting a shared-memory worker', supportsInterrupt: true },
        { stage: 'starting a PostMessage worker', supportsInterrupt: false },
    ]) {
        test(`interrupt while ${stage} prevents dispatch without restarting`, async () => {
            const gate = deferred<void>();
            const clearing = stage === 'clearing output';
            const { clearOutput, execute, interrupt, restart, warning, end } = fixture(
                supportsInterrupt,
                clearing ? Promise.resolve() : gate.promise,
            );
            if (clearing) {
                clearOutput.onFirstCall().returns(gate.promise);
            }
            const batch = session.runCells([cell('first'), cell('second')]);
            await setImmediate();
            sinon.assert.calledOnce(clearOutput);
            await session.interrupt(restart);
            if (clearing) {
                gate.resolve();
            }
            await batch;
            sinon.assert.calledOnceWithMatch(end, false);
            sinon.assert.notCalled(execute);
            sinon.assert.notCalled(interrupt);
            sinon.assert.notCalled(warning);
            if (!clearing) {
                gate.resolve();
            }
            await session.runCells([cell('next')]);
            sinon.assert.calledOnceWithExactly(execute, 'next');
        });
    }

    test('interrupt while preparing a project skips dispatch and settles the mirror', async () => {
        const { worker, execute, interrupt, restart } = fixture();
        const gate = deferred<void>();
        const prepare = sandbox.stub().returns(gate.promise);
        const settle = sandbox.stub().resolves();
        Object.assign(worker, { mirror: { prepare, settle } });
        const batch = session.runCells([cell('first'), cell('second')]);
        await setImmediate();
        sinon.assert.calledOnce(prepare);
        await session.interrupt(restart);
        gate.resolve();
        await batch;
        sinon.assert.calledOnce(settle);
        sinon.assert.notCalled(execute);
        sinon.assert.notCalled(interrupt);
        await session.runCells([cell('next')]);
        sinon.assert.calledOnceWithExactly(execute, 'next');
    });

    test('a delayed PostMessage restart cannot discard a later execution', async () => {
        const { execute, restart, warning } = fixture(false);
        const first = deferred<WebRConsoleResult>();
        const second = deferred<WebRConsoleResult>();
        const answer = deferred<string>();
        execute.onFirstCall().returns(first.promise);
        execute.onSecondCall().returns(second.promise);
        warning.onFirstCall().returns(answer.promise as unknown as Thenable<never>);
        const batch = session.runCells([cell('first'), cell('second')]);
        await setImmediate();
        const pending = session.interrupt(restart);
        sinon.assert.calledOnce(warning);
        first.resolve('success');
        await setImmediate();
        sinon.assert.calledTwice(execute);
        answer.resolve('Restart webR');
        await pending;
        sinon.assert.notCalled(restart);
        warning.resolves('Restart webR' as never);
        await session.interrupt(restart);
        sinon.assert.calledOnce(restart);
        second.resolve('success');
        await batch;
    });
});
