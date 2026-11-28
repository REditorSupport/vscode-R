import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { WebR } from 'webr';
import { createWebRFileAccess } from '../../webr/filesystem';
import { prepareNodeWebR } from '../../webr/nodeRuntime';

suite('webR virtual filesystem', function () {
    this.timeout(60000);
    let root: string;
    let runtime: WebR;
    let files: ReturnType<typeof createWebRFileAccess>;
    let folder: string;

    suiteSetup(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-r-webr-files-'));
        const baseUrl = await prepareNodeWebR(root, (directory) =>
            fs.cp(path.dirname(require.resolve('webr')), directory, { recursive: true }),
        );
        const { WebR } = await import('webr');
        runtime = new WebR({ baseUrl, interactive: true });
        await runtime.init();
        files = createWebRFileAccess(runtime);
    });
    setup(async () => {
        folder = '/home/web_user/' + randomUUID();
        await runtime.FS.mkdir(folder);
    });
    suiteTeardown(async () => {
        runtime?.close();
        if (root) {
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    test('creates, reads, renames and deletes files visible to R', async () => {
        const directory = folder + '/notes';
        const file = directory + "/résumé #1 ('draft').R";
        const contents = new TextEncoder().encode('résultat <- 42\n');
        await files.createDirectory(directory);
        assert.equal((await files.stat(directory)).type, 'directory');
        await files.writeFile(file, contents, { create: true, overwrite: false });
        const info = await files.stat(file);
        assert.equal(info.type, 'file');
        assert.equal(info.size, contents.length);
        assert.ok(Number.isFinite(info.mtime));
        const read = await files.readFile(file);
        assert.deepEqual(Array.from(read.bytes), Array.from(contents));
        assert.equal(typeof read.version, 'string');
        assert.equal(
            await runtime.evalRString('readLines(file, encoding="UTF-8")', { env: { file } }),
            'résultat <- 42',
        );
        assert.deepEqual(await files.readDirectory(directory), [["résumé #1 ('draft').R", 'file']]);
        await assert.rejects(files.writeFile(file, contents, { create: true, overwrite: false }), {
            code: 'FileExists',
        });
        const renamed = directory + '/saved.R';
        await assert.rejects(
            files.writeFile(renamed, contents, { create: false, overwrite: true }),
            { code: 'FileNotFound' },
        );
        await files.rename(file, renamed, { overwrite: false });
        await assert.rejects(files.stat(file), { code: 'FileNotFound' });
        assert.deepEqual(Array.from((await files.readFile(renamed)).bytes), Array.from(contents));
        await runtime.evalRVoid('stopifnot(Sys.chmod(file, "0444"))', { env: { file: renamed } });
        assert.equal((await files.stat(renamed)).readonly, true);
        await assert.rejects(
            files.writeFile(renamed, contents, { create: false, overwrite: true }),
            { code: 'NoPermissions' },
        );
        await assert.rejects(files.delete(directory, { recursive: false }));
        const original = await runtime.evalRString('getwd()');
        await runtime.evalRVoid('setwd(path)', { env: { path: directory } });
        try {
            await assert.rejects(files.delete(directory, { recursive: true }));
            assert.deepEqual((await files.readFile(renamed)).bytes, contents);
        } finally {
            await runtime.evalRVoid('setwd(path)', { env: { path: original } });
        }
        await files.delete(directory, { recursive: true });
        await assert.rejects(files.stat(renamed), { code: 'FileNotFound' });
    });

    test('protects the working directory and its ancestors during directory mutations', async () => {
        const active = folder + '/active';
        const cwd = active + '/nested';
        const sibling = folder + '/act';
        await files.createDirectory(active);
        await files.createDirectory(cwd);
        await files.createDirectory(sibling);
        const original = await runtime.evalRString('getwd()');
        await runtime.evalRVoid('setwd(path); writeLines("before", "original.txt")', {
            env: { path: cwd },
        });
        try {
            await assert.rejects(files.rename(active, folder + '/moved', { overwrite: false }), {
                code: 'NoPermissions',
            });
            await assert.rejects(files.rename(sibling, active, { overwrite: true }), {
                code: 'NoPermissions',
            });
            await assert.rejects(files.rename(sibling, cwd, { overwrite: true }), {
                code: 'NoPermissions',
            });
            await assert.rejects(files.delete(active, { recursive: true }), {
                code: 'NoPermissions',
            });
            assert.equal(await runtime.evalRString('getwd()'), cwd);
            assert.equal(await runtime.evalRString('readLines("original.txt")'), 'before');
            await runtime.evalRVoid('writeLines("after", "relative.txt")');
            assert.equal(
                new TextDecoder().decode((await files.readFile(cwd + '/relative.txt')).bytes),
                'after\n',
            );
            await assert.rejects(files.stat(folder + '/moved'), { code: 'FileNotFound' });
            // A common name prefix is not an ancestor.
            await files.rename(sibling, folder + '/sibling', { overwrite: false });
        } finally {
            await runtime.evalRVoid('setwd(path)', { env: { path: original } });
        }
    });

    test('rejects a stale save even when R preserves the original size and modification time', async () => {
        const file = folder + '/sample.bin';
        // R may rewrite data and restore its timestamp, as data-copying tools do.
        const writeRBytes = (value: number) =>
            runtime.evalRVoid(
                'writeBin(as.raw(rep(value, 4)), file); stopifnot(Sys.setFileTime(file, as.POSIXct("2020-01-01", tz="UTC")))',
                { env: { file, value } },
            );
        await writeRBytes(1);
        const old = await files.readFile(file);
        const before = await files.stat(file);
        await writeRBytes(2);
        const after = await files.stat(file);
        assert.equal(after.size, before.size);
        assert.equal(after.mtime, before.mtime);
        const latest = await files.readFile(file);
        assert.notEqual(latest.version, old.version);
        await assert.rejects(
            files.writeFile(file, Uint8Array.of(3), {
                create: false,
                overwrite: true,
                expected: old.version,
            }),
            { code: 'FileModifiedSince' },
        );
        assert.deepEqual(Array.from((await files.readFile(file)).bytes), [2, 2, 2, 2]);
        await files.writeFile(file, Uint8Array.of(3), {
            create: false,
            overwrite: true,
            expected: latest.version,
        });
        assert.deepEqual(Array.from((await files.readFile(file)).bytes), [3]);
    });

    test('reports an oversized file without transferring its contents', async () => {
        const file = folder + '/oversized.bin';
        const bytes = 16 * 1024 * 1024 + 1;
        await runtime.FS.writeFile(file, new Uint8Array(bytes));
        assert.equal((await files.stat(file)).size, bytes);
        await assert.rejects(files.readFile(file), { code: 'Unavailable' });
    });

    test('excludes host mounts, symlinks, devices and private session state', async () => {
        const host = path.join(root, 'mount fixture');
        const mounted = folder + '/mounted';
        const virtual = folder + '/data.txt';
        await runtime.FS.writeFile(virtual, Uint8Array.of(17));
        await fs.mkdir(host);
        await fs.writeFile(path.join(host, 'fixture.txt'), 'host fixture');
        await runtime.FS.mkdir(mounted);
        await runtime.FS.mount('NODEFS', { root: host }, mounted);
        const alias = folder + '/alias.txt';
        assert.equal(
            await runtime.evalRBoolean('file.symlink(target, alias)', {
                env: { target: virtual, alias },
            }),
            true,
        );
        const scratch = '/tmp/vscode-r-interactive';
        await runtime.FS.mkdir(scratch);
        await runtime.FS.writeFile(scratch + '/marker', Uint8Array.of(19));
        const rootFolder = '/analysis-output';
        await runtime.FS.mkdir(rootFolder);
        await runtime.FS.writeFile(rootFolder + '/result', Uint8Array.of(21));
        const roots = (await files.readDirectory('/')).map(([name]) => name);
        assert.ok(roots.includes('analysis-output'));
        assert.deepEqual(Array.from((await files.readFile(rootFolder + '/result')).bytes), [21]);
        assert.ok(roots.includes('home'));
        assert.ok(!roots.includes('dev') && !roots.includes('proc') && !roots.includes('project'));
        assert.equal((await files.stat('/')).readonly, true);
        await assert.rejects(files.readFile('/dev/null'));
        await assert.rejects(files.stat('/proc/self'));
        await assert.rejects(files.readFile(scratch + '/marker'));
        await assert.rejects(files.readFile(alias));
        await assert.rejects(files.readFile(mounted + '/fixture.txt'));
        await assert.rejects(
            files.writeFile(mounted + '/fixture.txt', Uint8Array.of(0), {
                create: false,
                overwrite: true,
            }),
        );
        // A recursive operation must validate the whole directory before removing its first file.
        await assert.rejects(files.delete(folder, { recursive: true }));
        await assert.rejects(files.rename(folder, folder + '-moved', { overwrite: false }));
        assert.equal(await fs.readFile(path.join(host, 'fixture.txt'), 'utf8'), 'host fixture');
        assert.deepEqual(Array.from(await runtime.FS.readFile(virtual)), [17]);
        assert.deepEqual(Array.from(await runtime.FS.readFile(scratch + '/marker')), [19]);
    });
});
