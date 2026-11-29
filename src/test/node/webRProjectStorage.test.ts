import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    DesktopProjectStorage,
    remoteProjectScope,
    ownProjectRuntime,
    withProjectLock,
} from '../../interactive/projectStorage';
import { encodeProject, decodeProject, type ProjectTree } from '../../webr/projectArchive';

suite('desktop webR project storage', function () {
    let root: string;
    let bundle: string;
    let project: DesktopProjectStorage;
    const start: ProjectTree = new Map([
        ['src', null],
        ['src/fit.R', Buffer.from('1L')],
    ]);
    setup(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'webrproj-'));
        bundle = path.join(root, 'Analysis.webrproj');
        await fs.writeFile(bundle, await encodeProject(start));
        project = await DesktopProjectStorage.forBundle(bundle, path.join(root, 'registry'));
        await project.prepare();
    });
    teardown(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });
    const files = async () => decodeProject(await fs.readFile(bundle));

    function editorSave(store: DesktopProjectStorage, name: string, text: string) {
        const bytes = Buffer.from(text);
        return store.edit(
            () => fs.writeFile(path.join(store.directory, name), bytes),
            (tree) => {
                tree.set(name, bytes);
            },
        );
    }

    test('remote source trust belongs to a stable host identity even with identical file URIs', async () => {
        const sameHost = () =>
            remoteProjectScope(path.join(root, 'server-storage'), 'ssh-remote', 'host-a');
        const [a, b, c] = await Promise.all([sameHost(), sameHost(), sameHost()]);
        assert.ok(/^[0-9a-f]{64}$/.test(a));
        assert.equal(a, b);
        assert.equal(b, c);
        assert.equal(await sameHost(), a);
        assert.notEqual(
            await remoteProjectScope(path.join(root, 'server-storage'), 'ssh-remote', 'host-b'),
            a,
        );
        assert.notEqual(
            await remoteProjectScope(path.join(root, 'new-machine'), 'ssh-remote', 'host-a'),
            a,
        );
    });
    test('a second window retains the active checkout and declines an externally replaced archive', async () => {
        const second = await DesktopProjectStorage.forBundle(bundle, path.join(root, 'registry'));
        const release = await ownProjectRuntime(bundle, (error) => assert.fail(String(error)));
        try {
            await fs.writeFile(path.join(project.directory, 'work-in-progress'), 'half of a cell');
            await second.prepare();
            assert.ok(!(await files()).has('work-in-progress'));
            const revision = path.join(project.cache, 'revision.json');
            const original = JSON.parse(await fs.readFile(revision, 'utf8')) as Record<
                string,
                unknown
            >;
            await editorSave(second, 'src/fit.R', 'updated');
            // Simulate process death just after renaming the editor's bundle but before
            // finalizing the revision, while R has uncommitted changes on the checkout.
            const saved: unknown = JSON.parse(await fs.readFile(revision, 'utf8'));
            await fs.writeFile(revision, JSON.stringify({ ...original, next: saved }));
            await second.prepare();
            await editorSave(second, 'other-editor', 'also saved');
            assert.ok(!(await files()).has('work-in-progress'));
            assert.equal(Buffer.from((await files()).get('src/fit.R')!).toString(), 'updated');
            await fs.writeFile(
                bundle,
                await encodeProject(new Map([['external', Buffer.from('keep')]])),
            );
            await assert.rejects(second.prepare(), /changed outside/);
            assert.equal(
                await fs.readFile(path.join(project.directory, 'work-in-progress'), 'utf8'),
                'half of a cell',
            );
            assert.equal(
                await fs.readFile(path.join(project.directory, 'src/fit.R'), 'utf8'),
                'updated',
            );
            assert.deepEqual([...(await files()).keys()], ['external']);
        } finally {
            await release();
        }
    });

    test('a new window never swaps a clean directory beneath an active mount', async () => {
        const release = await ownProjectRuntime(bundle, (error) => assert.fail(String(error)));
        try {
            await fs.writeFile(
                bundle,
                await encodeProject(new Map([['other.R', Buffer.from('2L')]])),
            );
            await assert.rejects(project.prepare(), /changed outside/);
            assert.deepEqual(await fs.readdir(project.directory), ['src']);
        } finally {
            await release();
        }
        await project.prepare();
        assert.deepEqual(await fs.readdir(project.directory), ['other.R']);
    });

    test('publishes both editor and detached R writes and recovers an interrupted save', async () => {
        await editorSave(project, 'src/fit.R', '2L');
        assert.equal(Buffer.from((await files()).get('src/fit.R')!).toString(), '2L');
        await fs.writeFile(path.join(project.directory, 'result.bin'), Buffer.from([0, 255]));
        // Reopening recovers the on-disk checkout even when the agent never finished its cell.
        await project.prepare();
        assert.deepEqual((await files()).get('result.bin'), new Uint8Array([0, 255]));
        const fresh = await DesktopProjectStorage.forBundle(
            bundle,
            path.join(root, 'other-profile'),
        );
        await fresh.prepare();
        assert.deepEqual(
            await fs.readFile(path.join(fresh.directory, 'result.bin')),
            Buffer.from([0, 255]),
        );
    });

    test('keeps independent external changes and preserves dirty files for recovery', async () => {
        const revised = await encodeProject(new Map([['outside.R', Buffer.from('42')]]));
        await fs.writeFile(bundle, revised);
        await assert.rejects(editorSave(project, 'src/fit.R', 'unexpected'), /changed outside/);
        assert.equal(await fs.readFile(path.join(project.directory, 'src/fit.R'), 'utf8'), '1L');
        await fs.writeFile(path.join(project.directory, 'src/fit.R'), 'my edits');
        await assert.rejects(project.prepare(), /working files are preserved/);
        assert.deepEqual(await fs.readFile(bundle), Buffer.from(revised));
        assert.equal(
            await fs.readFile(path.join(project.directory, 'src/fit.R'), 'utf8'),
            'my edits',
        );
    });

    test('rejects invalid candidate trees before mutating the checkout', async () => {
        let edited = false;
        await assert.rejects(
            project.edit(
                async () => {
                    edited = true;
                    await fs.writeFile(path.join(project.directory, 'alias'), 'unexpected');
                },
                (tree) => {
                    tree.set('SRC/alias', Buffer.from('bad'));
                },
            ),
            /conflicting/i,
        );
        assert.equal(edited, false);
        assert.deepEqual(await fs.readdir(project.directory), ['src']);
    });

    test('retains a read-only archive without replacing it via a writable parent', async () => {
        await fs.chmod(bundle, 0o444);
        try {
            await assert.rejects(editorSave(project, 'src/fit.R', '2L'), /read-only/);
            await fs.writeFile(path.join(project.directory, 'fromR'), 'preserved');
            await assert.rejects(project.checkpoint(), /read-only/);
            assert.equal(
                await fs.readFile(path.join(project.directory, 'src/fit.R'), 'utf8'),
                '1L',
            );
            assert.ok(!(await files()).has('fromR'));
        } finally {
            await fs.chmod(bundle, 0o600);
        }
    });

    test('imports an externally updated archive over a clean checkout', async () => {
        await fs.writeFile(
            bundle,
            await encodeProject(
                new Map([
                    ['empty', null],
                    ['new.R', Buffer.from('new')],
                ]),
            ),
        );
        await project.prepare();
        assert.deepEqual((await fs.readdir(project.directory)).sort(), ['empty', 'new.R']);
        assert.equal(await fs.readFile(path.join(project.directory, 'new.R'), 'utf8'), 'new');
    });

    test('serializes writers; saving or opening does not release the independent session lock', async () => {
        const release = await ownProjectRuntime(bundle, (error) => assert.fail(String(error)));
        try {
            await withProjectLock(bundle, 'open', () => project.prepare());
            const b = await DesktopProjectStorage.forBundle(bundle, path.join(root, 'registry'));
            await Promise.all([editorSave(project, 'one', '1'), editorSave(b, 'two', '2')]);
            assert.ok((await files()).has('one'));
            assert.ok((await files()).has('two'));
            await assert.rejects(
                ownProjectRuntime(bundle, () => {}),
                /lock/i,
            );
        } finally {
            await release();
        }
        const again = await ownProjectRuntime(bundle, () => {});
        await again();
    });

    test('recovers after replacing the archive before recording the new revision', async () => {
        const revision = path.join(project.cache, 'revision.json');
        const old = await fs.readFile(revision);
        await editorSave(project, 'fromR', 'x');
        await fs.writeFile(revision, old);
        await editorSave(project, 'fromEditor', 'y');
        assert.ok((await files()).has('fromR'));
        assert.ok((await files()).has('fromEditor'));
    });
});
