import * as assert from 'assert';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import type { Memento } from 'vscode';
import '../../extension';
import { PackageManager } from '../../helpViewer/packages';
import { type HelpFile, RHelp } from '../../helpViewer';
import { mockExtensionContext } from '../common/mockvscode';

function jsonState(initial: Record<string, unknown> = {}): Memento {
    const values = new Map(Object.entries(initial));
    return {
        keys: () => [...values.keys()],
        get: <T>(key: string, fallback?: T) => (values.get(key) as T | undefined) ?? fallback,
        update: (key: string, value: unknown) => {
            if (value === undefined) {
                values.delete(key);
            } else {
                values.set(key, JSON.parse(JSON.stringify(value)) as unknown);
            }
            return Promise.resolve();
        },
    } as Memento;
}

const index = (name: string): HelpFile => ({
    requestPath: '/library/example/html/00Index.html',
    html: `<table><tr><td><a href="${name}.html">${name}</a></td><td>Description</td></tr></table>`,
});

function manager(
    state: Memento,
    getHelpFileForPath: () => Promise<HelpFile | undefined>,
    watchPackageChanges: () => void = () => undefined,
) {
    return new PackageManager({
        rPath: 'R',
        persistentState: state,
        rHelp: { getHelpFileForPath, watchPackageChanges } as unknown as RHelp,
    });
}

suite('R Help topic lookup', () => {
    let sandbox: sinon.SinonSandbox;
    let help: RHelp;

    setup(() => {
        sandbox = sinon.createSandbox();
        mockExtensionContext(path.resolve(__dirname, '../../..'), sandbox);
        sandbox.stub(vscode.commands, 'registerCommand');
        sandbox.stub(vscode.window, 'createTreeView');
        help = new RHelp({
            rPath: path.join(__dirname, 'missing-R'),
            rScriptFile: 'getAliases.R',
            persistentState: jsonState(),
            webviewScriptPath: '',
            webviewStylePath: '',
            rdToHtmlScriptFile: '',
            indexTemplatePath: '',
        });
        sandbox.stub(help, 'watchPackageChanges');
    });

    teardown(() => {
        help.dispose();
        sandbox.restore();
    });

    function selectTopic() {
        sandbox.stub(vscode.window, 'activeTextEditor').value({
            selection: new vscode.Selection(0, 0, 0, 5),
            document: { getText: () => 'print' },
        });
    }

    for (const lookup of ['searchHelpByAlias', 'openHelpForSelection'] as const) {
        test(`${lookup} reports a missing R executable once without opening the picker`, async () => {
            selectTopic();
            const error = sandbox.stub(vscode.window, 'showErrorMessage');
            const pick = sandbox.stub(vscode.window, 'showQuickPick');
            assert.strictEqual(await help[lookup](), false);
            sinon.assert.notCalled(pick);
            sinon.assert.calledOnce(error);
            assert.match(error.firstCall.args[0], /r\.executablePath/);
        });
    }

    test('a selected expression with a null alias list does not report a second error', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'r',
            content: 'x <- 1\nmean(x)',
        });
        sandbox.stub(vscode.window, 'activeTextEditor').value({
            document,
            selection: new vscode.Selection(1, 0, 1, 7),
        });
        const getAllAliases = sandbox.stub().resolves(null);
        sandbox.stub(help, 'aliasProvider').value({ getAllAliases });
        const error = sandbox.stub(vscode.window, 'showErrorMessage');

        assert.strictEqual(await help.openHelpForSelection(), false);
        sinon.assert.calledOnce(getAllAliases);
        sinon.assert.notCalled(error);
    });

    test('a successful lookup with no matches reports the selected topic', async () => {
        selectTopic();
        sandbox.stub(help.aliasProvider, 'getAllAliases').resolves([]);
        const error = sandbox.stub(vscode.window, 'showErrorMessage');
        assert.strictEqual(await help.openHelpForSelection(), false);
        sinon.assert.calledOnce(error);
        assert.match(error.firstCall.args[0], /"print"/);
    });

    test('a missing help page reports only the path of the matching topic', async () => {
        selectTopic();
        sandbox
            .stub(help.aliasProvider, 'getAllAliases')
            .resolves([{ alias: 'print', name: 'print', package: 'base' }]);
        sandbox.stub(help, 'getHelpFileForPath').resolves(undefined);
        const error = sandbox.stub(vscode.window, 'showErrorMessage');
        assert.strictEqual(await help.openHelpForSelection(), false);
        sinon.assert.calledOnce(error);
        assert.match(error.firstCall.args[0], /\/library\/base\/html\/print\.html/);
    });

    test('a qualified word under the cursor opens the matching package and preserves focus', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'r',
            content: 'base::print(x)',
        });
        sandbox.stub(vscode.window, 'activeTextEditor').value({
            document,
            selection: new vscode.Selection(0, 8, 0, 8),
        });
        sandbox.stub(help.aliasProvider, 'getAllAliases').resolves([
            { alias: 'print', name: 'print', package: 'base' },
            { alias: 'print', name: 'print', package: 'other' },
        ]);
        const show = sandbox.stub(help, 'showHelpForPath').resolves(true);
        const pick = sandbox.stub(vscode.window, 'showQuickPick');
        assert.strictEqual(await help.openHelpForSelection(true), true);
        sinon.assert.notCalled(pick);
        sinon.assert.calledOnceWithExactly(show, '/library/base/html/print.html', undefined, true);
    });
});

suite('Help package state and index requests', () => {
    test('favorites survive JSON persistence and can be removed after reloading', () => {
        const state = jsonState();
        const first = manager(state, () => Promise.resolve(undefined));
        first.addFavorite('base');
        first.addFavorite('stats');
        const reloaded = manager(state, () => Promise.resolve(undefined));
        assert.deepStrictEqual([...reloaded.favoriteNames], ['base', 'stats']);
        assert.deepStrictEqual(reloaded.removeFavorite('base'), ['stats']);
        assert.deepStrictEqual(
            [...manager(state, () => Promise.resolve(undefined)).favoriteNames],
            ['stats'],
        );
    });

    test('recovers legacy serialized Sets and ignores invalid favorite values', () => {
        for (const saved of [{}, ['base', 1, null], new Set(['base'])]) {
            const packages = manager(jsonState({ 'r.helpPanel.favoriteNamesSet': saved }), () =>
                Promise.resolve(undefined),
            );
            assert.doesNotThrow(() => packages.addFavorite('stats'));
            assert.ok(packages.favoriteNames.has('stats'));
            assert.ok([...packages.favoriteNames].every((name) => typeof name === 'string'));
        }
    });

    test('concurrent topic requests share one pending index fetch', async () => {
        let requests = 0;
        let finish!: (file: HelpFile) => void;
        const file = new Promise<HelpFile>((resolve) => {
            finish = resolve;
        });
        const packages = manager(jsonState(), () => {
            requests++;
            return file;
        });
        const first = packages.getTopics('example');
        const second = packages.getTopics('example');
        assert.strictEqual(requests, 1);
        finish(index('first'));
        const [a, b] = await Promise.all([first, second]);
        assert.deepStrictEqual(a, b);
        await packages.getTopics('example');
        assert.strictEqual(requests, 1);
    });

    test('reading a persisted package index starts watching for package changes', async () => {
        const state = jsonState();
        await manager(state, () => Promise.resolve(index('cached'))).getTopics('example');
        let watching = false;
        const packages = manager(
            state,
            () => assert.fail('Expected the cached index'),
            () => {
                watching = true;
            },
        );
        assert.ok((await packages.getTopics('example'))?.some((topic) => topic.name === 'cached'));
        assert.ok(watching);
    });

    test('clearing the cache prevents an older pending fetch from restoring stale topics', async () => {
        let finish!: (file: HelpFile) => void;
        const oldFile = new Promise<HelpFile>((resolve) => {
            finish = resolve;
        });
        let requests = 0;
        const packages = manager(jsonState(), () =>
            ++requests === 1 ? oldFile : Promise.resolve(index('latest')),
        );
        const pending = packages.getTopics('example');
        await packages.clearCachedFiles();
        finish(index('stale'));
        await pending;
        const latest = await packages.getTopics('example');
        assert.strictEqual(requests, 2);
        assert.ok(latest?.some((topic) => topic.name === 'latest'));
        assert.ok(!latest?.some((topic) => topic.name === 'stale'));
    });
});
