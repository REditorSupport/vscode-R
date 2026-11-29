import { parseDescriptor } from '../../jdvAdapter';
import {
    createListAdapter,
    listRequest,
    queryJdvTablePage,
    type Inspect,
} from '../../interactive/jdvTable';
import * as assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readSessionManifest } from '../../interactive/launcher';
import { DesktopProjectStorage } from '../../interactive/projectStorage';
import { encodeProject, decodeProject } from '../../webr/projectArchive';
import { prepareNodeWebR } from '../../webr/nodeRuntime';
import { AgentClient } from '../../interactive/client';
import { AgentWebRFileAccess } from '../../interactive/webRFiles';
import { DesktopWebRPackageSource } from '../../interactive/webRPackageStore';
import type { AgentConfig, SessionEvent, SessionManifest } from '../../interactive/protocol';

suite('R Interactive webR provider', function () {
    this.timeout(60000);
    let root: string;
    let project: string;
    let launchDirectory: string;
    let config: AgentConfig;
    let workers: { child: ChildProcess; closed: Promise<unknown> }[];
    let client: AgentClient;
    let manifest: SessionManifest;
    let events: SessionEvent[];

    setup(async () => {
        workers = [];
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-r-webr-'));
        project = path.join(root, 'my project');
        fs.mkdirSync(project);
        const baseUrl = await prepareNodeWebR(root, (directory) =>
            fs.promises.cp(path.dirname(require.resolve('webr')), directory, { recursive: true }),
        );
        config = {
            id: randomUUID(),
            generation: randomUUID(),
            label: 'webR test',
            directory: project,
            storage: path.join(root, 'session'),
            provider: 'webr',
            supervision: 'test',
            historyLimit: 100,
            maxOutputBytes: 1024 * 1024,
            maxJournalBytes: 4 * 1024 * 1024,
            // The npm distribution includes real Wasm assets for an offline test.
            backend: {
                kind: 'webr',
                options: { baseUrl },
            },
        };
        // Exercise the same process entry point as a managed Interactive agent.
        launchDirectory = path.join(root, 'launcher');
        fs.mkdirSync(launchDirectory);
        manifest = await startAgent(config);
        await connect();
    });

    async function startAgent(config: AgentConfig): Promise<SessionManifest> {
        fs.mkdirSync(config.storage, { mode: 0o700 });
        const configFile = path.join(config.storage, 'config.json');
        fs.writeFileSync(configFile, JSON.stringify(config));
        const child = spawn(
            process.execPath,
            [require.resolve('../../interactive/agentMain'), configFile],
            {
                cwd: launchDirectory,
                stdio: 'inherit',
            },
        );
        workers.push({ child, closed: once(child, 'close') });
        for (let i = 0; i < 500; i++) {
            const ready = readSessionManifest(config.storage, config.id, config.generation);
            if (ready?.status === 'idle') {
                return ready;
            }
            if (ready?.startupError || child.exitCode !== null || child.signalCode !== null) {
                throw new Error(ready?.startupError ?? 'webR agent exited during startup');
            }
            await delay(20);
        }
        throw new Error('webR agent did not become ready');
    }

    teardown(async () => {
        client?.close();
        for (const worker of workers) {
            worker.child.kill();
        }
        await Promise.all(workers.map((worker) => worker.closed));
        fs.rmSync(root, { recursive: true, force: true });
    });

    async function connect(): Promise<void> {
        events = [];
        client = new AgentClient(manifest);
        client.on('event', (event: SessionEvent) => events.push(event));
        await client.connect({ claim: true });
        await client.subscribe(0);
    }
    async function submit(code: string): Promise<string> {
        const id = randomUUID();
        await client.request('submit', { submission: { id, code } });
        return id;
    }
    async function wait(id: string | undefined, type: string): Promise<SessionEvent> {
        for (let i = 0; i < 500; i++) {
            const event = events.find((item) => item.executionId === id && item.type === type);
            if (event) {
                return event;
            }
            await delay(20);
        }
        throw new Error('Missing ' + type + ' for ' + id + ': ' + JSON.stringify(events.slice(-6)));
    }
    function inspect<T>(method: string, params: Record<string, unknown>): Promise<T> {
        return client.request<T>('inspect', { method, params });
    }
    function output(id: string): string {
        return events
            .filter((event) => event.type === 'stream' && event.executionId === id)
            .map((e) => e.data.text)
            .join('');
    }

    test('reads and saves a paged binary session file through a controlling agent connection', async () => {
        const files = new AgentWebRFileAccess(client);
        const directory = '/home/web_user/editor';
        const file = directory + '/sample.bin';
        await files.createDirectory(directory);
        // Larger than a JSON-lines frame even before base64 encoding.
        const bytes = new Uint8Array(4 * 1024 * 1024 + 31);
        for (let index = 0; index < bytes.length; index++) {
            bytes[index] = index % 251;
        }
        await files.writeFile(file, bytes, { create: true, overwrite: false });
        const read = await files.readFile(file);
        assert.equal(Buffer.compare(read.bytes, bytes), 0);
        assert.equal((await files.stat(file)).size, bytes.length);
        assert.deepEqual(await files.readDirectory(directory), [['sample.bin', 'file']]);
        const owner = await submit(`stopifnot(file.size("${file}") == ${bytes.length})`);
        assert.equal((await wait(owner, 'finished')).data.state, 'success', output(owner));

        const observer = new AgentClient(manifest);
        try {
            await observer.connect({ claim: false });
            assert.equal(observer.control, false);
            const observed = new AgentWebRFileAccess(observer);
            assert.equal(Buffer.compare((await observed.readFile(file)).bytes, bytes), 0);
            await assert.rejects(observed.createDirectory(directory + '/observer'), {
                code: 'NoPermissions',
            });
            await assert.rejects(observed.delete(file, { recursive: false }), {
                code: 'NoPermissions',
            });
            await assert.rejects(
                client.request('webRFiles', {
                    generation: randomUUID(),
                    action: 'readFile',
                    path: file,
                }),
                /generation/i,
            );
        } finally {
            observer.close();
        }

        // Desktop project files already have native editor URIs.
        fs.writeFileSync(path.join(project, 'workspace.txt'), 'host contents');
        await assert.rejects(files.readFile('/project/workspace.txt'), { code: 'NoPermissions' });
        await assert.rejects(
            files.writeFile('/project/workspace.txt', Uint8Array.of(0), {
                create: false,
                overwrite: true,
            }),
            { code: 'NoPermissions' },
        );
        assert.equal(fs.readFileSync(path.join(project, 'workspace.txt'), 'utf8'), 'host contents');
        const running = await submit('repeat {}');
        await wait(running, 'started');
        await assert.rejects(files.stat(file), { code: 'Unavailable' });
        await client.request('interrupt');
        assert.equal((await wait(running, 'finished')).data.state, 'interrupted');

        const renamed = directory + '/renamed.bin';
        await files.rename(file, renamed, { overwrite: false });
        await files.delete(directory, { recursive: true });
        await assert.rejects(files.stat(renamed), { code: 'FileNotFound' });
    });

    test('commits complete writes only for the same connection, controller and file version', async () => {
        const files = new AgentWebRFileAccess(client);
        const file = '/home/web_user/edits.bin';
        const before = await files.writeFile(file, Uint8Array.of(1), {
            create: true,
            overwrite: false,
        });
        const begin = (expected: string) =>
            client.request<string>('webRFiles', {
                action: 'beginWrite',
                path: file,
                size: 3,
                create: false,
                overwrite: true,
                expected,
            });
        const append = (token: string) =>
            client.request('webRFiles', {
                action: 'writeChunk',
                token,
                offset: 0,
                data: Buffer.from([9, 8, 7]).toString('base64'),
            });
        const commit = (token: string) =>
            client.request('webRFiles', { action: 'commitWrite', token });

        await assert.rejects(
            client.request('webRFiles', {
                action: 'beginWrite',
                path: file,
                size: 16 * 1024 * 1024 + 1,
                create: true,
                overwrite: true,
            }),
        );
        const oversizedChunk = await client.request<string>('webRFiles', {
            action: 'beginWrite',
            path: file,
            size: 512 * 1024,
            create: false,
            overwrite: true,
            expected: before,
        });
        await assert.rejects(
            client.request('webRFiles', {
                action: 'writeChunk',
                token: oversizedChunk,
                offset: 0,
                data: Buffer.alloc(256 * 1024 + 1).toString('base64'),
            }),
        );
        await client
            .request('webRFiles', { action: 'abortWrite', token: oversizedChunk })
            .catch(() => {});
        assert.deepEqual(Array.from((await files.readFile(file)).bytes), [1]);

        const stale = await begin(before);
        await append(stale);
        const changed = await submit(`writeBin(as.raw(2), "${file}")`);
        assert.equal((await wait(changed, 'finished')).data.state, 'success', output(changed));
        await assert.rejects(commit(stale), /FileModifiedSince/);
        const actual = await files.readFile(file);
        assert.deepEqual(Array.from(actual.bytes), [2]);

        const partial = await begin(actual.version);
        await client.request('webRFiles', {
            action: 'writeChunk',
            token: partial,
            offset: 0,
            data: Buffer.from([9]).toString('base64'),
        });
        await assert.rejects(commit(partial));
        assert.deepEqual(Array.from((await files.readFile(file)).bytes), [2]);

        const lost = await begin(actual.version);
        await append(lost);
        client.close();
        // Reuse the client ID and generation. A new socket cannot finish an old upload.
        await client.connect({ claim: true });
        await assert.rejects(commit(lost));
        assert.deepEqual(Array.from((await files.readFile(file)).bytes), [2]);

        const lease = await begin(actual.version);
        await append(lease);
        const other = new AgentClient(manifest);
        try {
            await other.connect({ claim: false });
            assert.equal(await other.claim(true), true);
            await assert.rejects(commit(lease), /control|observing|NoPermissions/i);
            await assert.rejects(
                other.request('webRFiles', { action: 'commitWrite', token: lease }),
            );
            assert.deepEqual(
                Array.from((await new AgentWebRFileAccess(other).readFile(file)).bytes),
                [2],
            );
            assert.ok(await client.claim(true));
            // Regaining control must not revive uploads staged during the lost lease.
            await assert.rejects(commit(lease), /upload/i);
            const renewed = await begin(actual.version);
            await append(renewed);
            assert.ok(await client.claim());
            await commit(renewed);
            assert.deepEqual(Array.from((await files.readFile(file)).bytes), [9, 8, 7]);
        } finally {
            other.close();
        }
    });

    test('file.edit opens a path relative to R and preserves an explicitly configured editor', async () => {
        const directory = '/home/web_user/editing';
        const name = "résumé 'draft' #1.R";
        const literal = JSON.stringify(name);
        const opened = await submit(
            [
                `dir.create("${directory}"); setwd("${directory}")`,
                `writeLines("value <- 1", ${literal})`,
                `utils::file.edit(${literal})`,
                'cat("cell completed after file.edit")',
            ].join('\n'),
        );
        assert.equal((await wait(opened, 'finished')).data.state, 'success', output(opened));
        assert.match(output(opened), /cell completed after file.edit/);
        await wait(opened, 'notification');
        const openEvents = () =>
            events.filter(
                (event) => event.type === 'notification' && event.data.method === 'webR/openFile',
            );
        assert.deepEqual(
            openEvents().map((event) => (event.data.params as { path: string }).path),
            [directory + '/' + name],
        );

        assert.equal((openEvents()[0].data.params as { create: boolean }).create, true);
        const configure = await submit(
            'options(editor = function(file, title) { chosen_editor_file <<- file })',
        );
        assert.equal((await wait(configure, 'finished')).data.state, 'success', output(configure));
        const custom = await submit(
            `file.edit(${literal}); stopifnot(identical(chosen_editor_file, ${literal}))`,
        );
        assert.equal((await wait(custom, 'finished')).data.state, 'success', output(custom));
        assert.equal(openEvents().length, 1);
    });

    test('opens readable text help and retains pager output after file.show removes its source', async () => {
        const files = new AgentWebRFileAccess(client);
        const openedPaths = (id: string) =>
            events
                .filter(
                    (event) =>
                        event.executionId === id &&
                        event.type === 'notification' &&
                        event.data.method === 'webR/openFile',
                )
                .map((event) => (event.data.params as { path: string }).path);
        const help = await submit('?mean');
        assert.equal((await wait(help, 'finished')).data.state, 'success', output(help));
        const helpEvent = await wait(help, 'notification');
        assert.equal((helpEvent.data.params as { create: boolean }).create, false);
        const helpPages = openedPaths(help);
        assert.equal(helpPages.length, 1);
        assert.match(helpPages[0], /^\/tmp\/[^/]+\.txt$/);
        assert.equal((await files.stat(helpPages[0])).readonly, true);
        const page = new TextDecoder().decode((await files.readFile(helpPages[0])).bytes);
        assert.match(page, /Arithmetic Mean/);
        assert.ok(
            !page.includes('\b'),
            'A text editor should not receive pager overstrike controls',
        );

        const path = '/home/web_user/pager source.txt';
        const source = JSON.stringify(path);
        const show = await submit(
            `writeLines(c("first", "second"), ${source}); file.show(${source}, title="File contents", delete.file=TRUE); stopifnot(!file.exists(${source}))`,
        );
        assert.equal((await wait(show, 'finished')).data.state, 'success', output(show));
        const reportEvent = await wait(show, 'notification');
        assert.equal((reportEvent.data.params as { create: boolean }).create, false);
        const reports = openedPaths(show);
        assert.equal(reports.length, 1);
        assert.notEqual(reports[0], path);
        assert.equal(
            new TextDecoder().decode((await files.readFile(reports[0])).bytes),
            'first\nsecond\n',
        );
        await assert.rejects(files.stat(path), { code: 'FileNotFound' });

        const configure = await submit(
            'options(pager = function(files, ...) { chosen_pager_lines <<- readLines(files[1]) })',
        );
        assert.equal((await wait(configure, 'finished')).data.state, 'success', output(configure));
        const custom = await submit(
            `writeLines("custom", ${source}); file.show(${source}); stopifnot(identical(chosen_pager_lines, "custom"))`,
        );
        assert.equal((await wait(custom, 'finished')).data.state, 'success', output(custom));
        assert.deepEqual(openedPaths(custom), []);
    });

    test('pages native project files into read-only snapshots while keeping generic file access isolated', async () => {
        const files = new AgentWebRFileAccess(client);
        const title = 'Project note';
        const name = "notes #1 ('demo').txt";
        const target = path.join(project, name);
        fs.writeFileSync(target, 'first line\nsecond line\n');
        const page = await submit(
            `file.show(${JSON.stringify(name)}, title=${JSON.stringify(title)}, delete.file=TRUE)`,
        );
        assert.equal((await wait(page, 'finished')).data.state, 'success', output(page));
        const notification = await wait(page, 'notification');
        assert.equal(notification.data.method, 'webR/openFile');
        const params = notification.data.params as { path: string; create: boolean };
        assert.equal(params.create, false);
        assert.match(params.path, /^\/tmp\/.+\.txt$/);
        assert.equal((await files.stat(params.path)).readonly, true);
        assert.equal(
            new TextDecoder().decode((await files.readFile(params.path)).bytes),
            'first line\nsecond line\n',
        );
        assert.equal(fs.existsSync(target), false);
        fs.writeFileSync(target, 'retained');
        const keep = await submit(`file.show(${JSON.stringify(name)})`);
        assert.equal((await wait(keep, 'finished')).data.state, 'success', output(keep));
        await wait(keep, 'notification');
        assert.equal(fs.readFileSync(target, 'utf8'), 'retained');
        await assert.rejects(files.readFile('/project/' + name), { code: 'NoPermissions' });

        // A directory junction works without special symlink privileges on Windows.
        const outside = path.join(root, 'outside-project');
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, 'example.txt'), 'unrelated');
        fs.symlinkSync(outside, path.join(project, 'linked'), 'junction');
        const link = await submit('file.show("linked/example.txt", delete.file=TRUE)');
        assert.equal((await wait(link, 'finished')).data.state, 'error');
        assert.equal(fs.readFileSync(path.join(outside, 'example.txt'), 'utf8'), 'unrelated');
        assert.ok(
            !events.some((event) => event.executionId === link && event.type === 'notification'),
        );
    });

    test('downloads a repository index with private host scratch files and the R project as its working directory', async () => {
        // This makes the upstream synchronous HTTP bridge fail in the launcher
        // directory even when a privileged runner could write to a read-only folder.
        fs.mkdirSync(path.join(launchDirectory, '.node-xmlhttprequest-sync-' + manifest.agentPid));
        const index = 'Package: fixture\nVersion: 1.0.0\n';
        const http = createServer((_request, response) => response.end(index));
        try {
            http.listen(0, '127.0.0.1');
            await once(http, 'listening');
            const address = http.address();
            assert.ok(address && typeof address === 'object');
            const id = await submit(
                [
                    'stopifnot(getwd() == "/project")',
                    'writeLines(webr::eval_js("process.cwd()"), "host-cwd.txt")',
                    `download.file("http://127.0.0.1:${address.port}/PACKAGES", "PACKAGES", quiet = TRUE)`,
                ].join('\n'),
            );
            assert.equal((await wait(id, 'finished')).data.state, 'success', output(id));
            assert.equal(fs.readFileSync(path.join(project, 'PACKAGES'), 'utf8'), index);
            const hostCwd = fs.readFileSync(path.join(project, 'host-cwd.txt'), 'utf8').trimEnd();
            assert.equal(fs.realpathSync(hostCwd), fs.realpathSync(path.join(root, 'session')));
        } finally {
            http.close();
        }
    });

    test('shows native table and list outputs with live paging and nested navigation', async () => {
        assert.equal(manifest.capabilities.tables, true);
        assert.equal(manifest.capabilities.inspection, false);
        const opened: Record<string, unknown>[] = [];
        const allOpened = new Promise<void>((resolve) => {
            client.on('hint', (method: string, params: Record<string, unknown>) => {
                if (method === 'webR/view') {
                    opened.push(params);
                    if (opened.length === 3) {
                        resolve();
                    }
                }
            });
        });
        const id = await submit(
            [
                'lst <- list(first = 1, nested = list(frame = mtcars), last = "end")',
                'View(mtcars, "My table")',
                'mtcars',
                'View(lst, "My tree")',
                'View(1:3, "My vector")',
                'lst',
            ].join('\n'),
        );
        assert.equal((await wait(id, 'finished')).data.state, 'success', output(id));
        const displays = events
            .filter((e) => e.executionId === id && e.type === 'display')
            .map((e) => e.data);
        assert.deepEqual(
            displays.map((d) => d.kind),
            ['table', 'list'],
        );
        const [table, list] = displays;
        await allOpened;
        assert.deepEqual(
            opened.map((info) => info.title),
            ['My table', 'My tree', 'My vector'],
        );
        assert.deepEqual(
            opened.map((info) => parseDescriptor(JSON.parse(String(info.descriptor))).kind),
            ['grid', 'tree', 'tree'],
        );
        await client.subscribe(0);
        assert.equal(opened.length, 3, 'an explicit View must never be replayed');

        assert.equal(table.totalRows, 32);
        assert.equal((table.rows as unknown[]).length, 20);
        const preview = table.rows as Record<string, unknown>[];
        assert.equal(preview[0]['0'], 'Mazda RX4');
        assert.equal(preview[0]['1'], 21);
        assert.equal(typeof table.printedText, 'string');

        const request: Inspect = ({ method, params }) => inspect(method, params);
        const sorted = await queryJdvTablePage(
            table,
            {
                start: 0,
                sortModel: [{ colId: '1', sort: 'desc' }],
            },
            request,
        );
        assert.deepEqual(
            (sorted.rows as Record<string, unknown>[]).slice(0, 2).map((row) => row['0']),
            ['Toyota Corolla', 'Fiat 128'],
        );
        const adapter = await createListAdapter(list, request);
        const items = await listRequest(
            adapter,
            list,
            { action: 'listPage', path: [2], start: 1 },
            request,
        );
        assert.match(JSON.stringify(items.result), /frame/);
        const item = await listRequest(
            adapter,
            list,
            { action: 'listItem', path: [2], index: 1 },
            request,
        );
        assert.ok(item.open);
        const child = await inspect<{ handleId: string; descriptor: string }>('webr_handle_open', {
            handle_id: list.handleId,
            path: item.open.path,
        });
        assert.equal(parseDescriptor(JSON.parse(child.descriptor)).nrow, 32);
        const page = await inspect<{ json: string }>('jdv_handle_request', {
            handle_id: child.handleId,
            method: 'grid/rows',
            params: { offset: 31, limit: 1 },
        });
        assert.match(page.json, /Volvo 142E/);
        assert.equal(await inspect('jdv_handle_close', { handle_id: child.handleId }), true);
        await assert.rejects(
            inspect('jdv_handle_request', { handle_id: child.handleId, method: 'grid/rows' }),
            /no longer available/,
        );
        await assert.rejects(
            inspect('workspace_children', { name: 'lst' }),
            /does not support inspection/,
        );
        await assert.rejects(
            inspect('jdv_handle_request', { handle_id: table.handleId, method: 'eval' }),
            /Unsupported/,
        );
    });

    test('bounds retained previews and uses handles for remaining table and list rows', async () => {
        const id = await submit(
            'stopifnot(!"jdv" %in% loadedNamespaces(), !"vscodeRjdv" %in% .packages(all.available=TRUE)); data.frame(x = seq_len(2000))\nas.list(seq_len(502))',
        );
        assert.equal((await wait(id, 'finished')).data.state, 'success', output(id));
        const [table, list] = events
            .filter((e) => e.type === 'display' && e.executionId === id)
            .map((e) => e.data);
        assert.equal(table.sourceRows, 2000);
        assert.equal(table.totalRows, 2000);
        assert.equal((table.rows as unknown[]).length, 20);
        assert.match(String(table.printedScope), /1,000 of 2,000/);
        const request: Inspect = ({ method, params }) => inspect(method, params);
        const full = await queryJdvTablePage(table, { start: 1980 }, request);
        assert.equal(Number((full.rows as Record<string, unknown>[])[19]['1']), 2000);
        assert.equal((list.children as unknown[]).length, 200);
        const adapter = await createListAdapter(list, request);
        const rest = await listRequest(
            adapter,
            list,
            { action: 'listPage', path: [], start: 501 },
            request,
        );
        assert.deepEqual(
            (rest.result as { children: { index: number }[] }).children.map((item) => item.index),
            [501, 502],
        );
    });

    test('commits project files written by a real webR agent after the editor disconnects', async () => {
        const bundle = path.join(root, 'portable.webrproj');
        await fs.promises.writeFile(
            bundle,
            await encodeProject(new Map([['value.R', Buffer.from('41L')]])),
        );
        const volume = await DesktopProjectStorage.forBundle(bundle, root);
        await volume.prepare();
        client.close();
        manifest = await startAgent({
            ...config,
            id: randomUUID(),
            generation: randomUUID(),
            storage: path.join(root, 'project-session'),
            directory: volume.directory,
            projectBundle: volume.bundle,
        });
        assert.equal(manifest.projectBundle, volume.bundle);
        await connect();
        const id = await submit(
            'writeLines("in progress","result.txt"); for(i in 1:500) { if(file.exists("continue")) break; Sys.sleep(0.025) }; stopifnot(file.exists("continue")); writeLines(as.character(source("value.R")$value + 1L), "result.txt")',
        );
        await wait(id, 'started');
        client.close();
        for (let i = 0; i < 200 && !fs.existsSync(path.join(volume.directory, 'result.txt')); i++) {
            await delay(25);
        }
        assert.equal(
            await fs.promises.readFile(path.join(volume.directory, 'result.txt'), 'utf8'),
            'in progress\n',
        );
        await volume.prepare(); // Explorer attaches while the original editor is closed and the cell is busy.
        await volume.edit(
            () => fs.promises.writeFile(path.join(volume.directory, 'editor.txt'), 'saved'),
            (next) => {
                next.set('editor.txt', Buffer.from('saved'));
            },
        );
        const midCell = await decodeProject(await fs.promises.readFile(bundle));
        assert.ok(midCell.has('editor.txt'));
        assert.ok(
            !midCell.has('result.txt'),
            'A partial cell must not reach the portable archive on an editor save.',
        );
        await fs.promises.writeFile(path.join(volume.directory, 'continue'), 'go');
        let result = '';
        for (let i = 0; i < 200 && result !== '42'; i++) {
            const tree = await decodeProject(await fs.promises.readFile(bundle));
            result = Buffer.from(tree.get('result.txt') ?? [])
                .toString()
                .trim();
            if (result !== '42') {
                await delay(30);
            }
        }
        assert.equal(result, '42');
        await connect();
        await fs.promises.writeFile(
            bundle,
            await encodeProject(new Map([['outside', Buffer.from('keep')]])),
        );
        const conflict = await submit('writeLines("recover this", "result.txt")');
        assert.equal((await wait(conflict, 'finished')).data.state, 'error');
        assert.match(output(conflict), /Could not save webR project/);
        assert.equal(
            await fs.promises.readFile(path.join(volume.directory, 'result.txt'), 'utf8'),
            'recover this\n',
        );
        assert.ok((await decodeProject(await fs.promises.readFile(bundle))).has('outside'));
    });

    test('mounts a project and retains R objects, files and PNG output across an editor reconnect', async () => {
        assert.equal(manifest.backend, 'webr');
        assert.equal(manifest.rPath, undefined);
        assert.equal(manifest.rPid, undefined);
        assert.match(manifest.rVersion!, /^R version /);
        fs.writeFileSync(path.join(project, 'data.csv'), 'x,y\n1,3\n2,5\n3,7\n');
        fs.writeFileSync(path.join(project, 'fit.R'), 'fit <- lm(y ~ x, read.csv("data.csv"))\n');
        const first = await submit(
            'source("fit.R")\nplot(1:3)\nplot(3:1)\nwarning("cell warning")',
        );
        assert.equal((await wait(first, 'finished')).data.state, 'success');
        assert.match(output(first), /cell warning/);
        const plots = events.filter(
            (event) => event.executionId === first && event.type === 'display',
        );
        assert.equal(plots.length, 2);
        for (const plot of plots) {
            assert.equal(plot.data.mime, 'image/png');
            assert.equal(typeof plot.data.asset, 'string');
        }
        client.close();
        await connect();
        const snapshot = await client.snapshot();
        assert.ok(snapshot.events.some((e) => e.executionId === first && e.type === 'display'));
        const next = await submit(
            'writeLines(as.character(unname(coef(fit)[2])), "slope.txt")\ncoef(fit)[2]',
        );
        assert.equal((await wait(next, 'finished')).data.state, 'success');
        assert.equal(fs.readFileSync(path.join(project, 'slope.txt'), 'utf8').trim(), '2');
    });

    test('delivers widgets, tables, text fragments and nested input in expression order', async () => {
        // Exercise the HTML transport without downloading an optional widget package in CI.
        const id = await submit(
            [
                'folder <- tempfile(); dir.create(folder); writeLines("<p>widget</p>", file.path(folder, "index.html"))',
                'emit <- environment(getOption("vscodeR.webR.execute"))$send_widget',
                'cat("prefix"); emit(folder, 1L); data.frame(x = 1:2); cat("next"); emit(folder, 1L)',
                'reply <- readline("value? "); cat(paste("answer", reply))',
            ].join('\n'),
        );
        const prompt = await wait(id, 'input');
        const seen = events
            .filter((item) => item.executionId === id)
            .flatMap((item) => {
                if (item.type === 'input') {
                    return ['input'];
                }
                if (item.type === 'display') {
                    return [String(item.data.kind)];
                }
                if (item.type === 'stream' && ['prefix', 'next'].includes(String(item.data.text))) {
                    return [String(item.data.text)];
                }
                return [];
            });
        assert.deepEqual(seen, ['prefix', 'html', 'table', 'next', 'html', 'input']);
        await client.request('input', { id: prompt.data.inputId, executionId: id, value: 'ok' });
        assert.equal((await wait(id, 'finished')).data.state, 'success');
        assert.match(output(id), /answer ok/);
    });

    test('reports cell errors, answers nested prompts, and interrupts a busy or waiting cell without losing R state', async () => {
        const bad = await submit('stop("sample error")');
        assert.equal((await wait(bad, 'finished')).data.state, 'error');
        assert.match(output(bad), /sample error/);
        const question = await submit('word <- readline("> "); cat(word)');
        const prompt = await wait(question, 'input');
        await client.request('input', {
            id: prompt.data.inputId,
            executionId: question,
            value: 'kept',
        });
        assert.equal((await wait(question, 'finished')).data.state, 'success');
        assert.match(output(question), /kept/);
        const busy = await submit('repeat { }');
        await wait(busy, 'started');
        await client.request('interrupt');
        assert.equal((await wait(busy, 'finished')).data.state, 'interrupted');
        const waiting = await submit('readline("another prompt")');
        await wait(waiting, 'input');
        await client.request('interrupt');
        assert.equal((await wait(waiting, 'finished')).data.state, 'interrupted');
        const next = await submit('cat(word)');
        assert.equal((await wait(next, 'finished')).data.state, 'success');
        assert.match(output(next), /kept/);
        const quitting = await submit('q("no", runLast=FALSE)');
        await wait(quitting, 'finished');
        assert.equal((await client.snapshot()).manifest.status, 'exited');
    });

    async function withPackageRepository(operation: () => Promise<void>): Promise<void> {
        // Serve a tiny binary fixture through the ordinary package index and tarball paths.
        const server = createServer((request, response) => {
            const name = request.url?.split('/').at(-1);
            if (request.url?.startsWith('/unavailable/')) {
                response.writeHead(503).end();
            } else if (name === 'PACKAGES.rds' || name === 'vscoderfixture_1.0.0.tgz') {
                response.end(fs.readFileSync(path.join(project, name)));
            } else {
                response.writeHead(404).end();
            }
        });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        try {
            const address = server.address();
            assert.ok(address && typeof address === 'object');
            const fixture = await submit(`local({
                pkg <- "vscoderfixture"
                dir.create(file.path(pkg, "Meta"), recursive = TRUE)
                meta <- readRDS(system.file("Meta", "package.rds", package = "datasets"))
                meta$DESCRIPTION[c("Package", "Version")] <- c(pkg, "1.0.0")
                write.dcf(as.data.frame(as.list(meta$DESCRIPTION)), file.path(pkg, "DESCRIPTION"))
                saveRDS(meta, file.path(pkg, "Meta", "package.rds"))
                dir.create(file.path(pkg, "R"))
                writeLines(c(
                    "fixture_add <- function(fixture_amount = 17L) fixture_amount + 1L",
                    ".onLoad <- function(...) if (isTRUE(getOption('vscoderfixture.track'))) writeLines('loaded', 'fixture-loaded')"
                ), file.path(pkg, "R", pkg))
                writeLines("export(fixture_add)", file.path(pkg, "NAMESPACE"))
                utils::tar("vscoderfixture_1.0.0.tgz", pkg, tar = "internal", compression = "gzip")
                index <- as.matrix(data.frame(Package = pkg, Version = "1.0.0",
                    Depends = NA_character_, Imports = NA_character_, LinkingTo = NA_character_, row.names = pkg))
                saveRDS(index, "PACKAGES.rds")

                options(webr_pkg_repos = "http://127.0.0.1:${address.port}")
            })`);
            assert.equal((await wait(fixture, 'finished')).data.state, 'success', output(fixture));
            await operation();
        } finally {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    }

    test('publishes installed and attached package state from the owning webR generation', async () => {
        const name = 'vscoderfixture';
        const source = new DesktopWebRPackageSource(config.storage, manifest.generation);
        async function current() {
            const revision = (await client.snapshot()).manifest.webRPackageRevision;
            assert.notEqual(revision, undefined);
            source.update(revision);
            const context = source.current();
            assert.ok(context);
            assert.equal(context.revision, revision);
            return context;
        }
        await withPackageRepository(async () => {
            // Package discovery must leave user code and namespace loading hooks untouched.
            const installed = await submit(`
                previous_libs <- .libPaths()
                session_lib <- tempfile()
                dir.create(session_lib)
                .libPaths(c(session_lib, previous_libs))
                options(vscoderfixture.track = TRUE)
                install.packages("vscoderfixture", quiet = TRUE)
                stopifnot(!("vscoderfixture" %in% loadedNamespaces()))
            `);
            assert.equal(
                (await wait(installed, 'finished')).data.state,
                'success',
                output(installed),
            );
            const available = await current();
            const pkg = available.packages.find((item) => item.name === name);
            assert.ok(pkg);
            assert.equal(pkg.version, '1.0.0');
            const digest = pkg.archive;
            assert.ok(digest);
            assert.ok(!available.attached.includes(name));
            assert.ok(!fs.existsSync(path.join(project, 'fixture-loaded')));
            const unchanged = await submit('invisible(42L)');
            assert.equal((await wait(unchanged, 'finished')).data.state, 'success');
            assert.equal((await current()).revision, available.revision);

            const archive = await source.readArchive(digest);
            assert.equal(createHash('sha256').update(archive).digest('hex'), digest);
            fs.writeFileSync(path.join(project, 'unrelated.txt'), 'user project file');
            await assert.rejects(async () =>
                source.readArchive(path.join(project, 'unrelated.txt')),
            );
            await assert.rejects(async () => source.readArchive('0'.repeat(64)));

            const loaded = await submit('library(vscoderfixture); stopifnot(fixture_add() == 18L)');
            assert.equal((await wait(loaded, 'finished')).data.state, 'success', output(loaded));
            const attached = await current();
            assert.ok(attached.attached.includes(name));
            assert.equal(attached.packages.find((item) => item.name === name)?.archive, digest);
            assert.ok(attached.revision > available.revision);
            assert.equal(
                fs.readFileSync(path.join(project, 'fixture-loaded'), 'utf8').trim(),
                'loaded',
            );

            // Restore an editor connection and package reader without re-executing the cell.
            client.close();
            await connect();
            const restored = new DesktopWebRPackageSource(config.storage, manifest.generation);
            restored.update((await client.snapshot()).manifest.webRPackageRevision);
            assert.deepEqual(restored.current(), attached);
            assert.deepEqual(await restored.readArchive(digest), archive);

            const secondConfig = {
                ...config,
                id: randomUUID(),
                generation: randomUUID(),
                storage: path.join(root, 'peer'),
            };
            const second = await startAgent(secondConfig);
            const peer = new AgentClient(second);
            try {
                await peer.connect({ claim: true });
                const peerSource = new DesktopWebRPackageSource(
                    secondConfig.storage,
                    second.generation,
                );
                peerSource.update((await peer.snapshot()).manifest.webRPackageRevision);
                const peerContext = peerSource.current();
                assert.ok(!peerContext?.packages.some((item) => item.name === name));
                assert.ok(!peerContext?.attached.includes(name));
                await assert.rejects(async () => peerSource.readArchive(digest));
                const wrongGeneration = new DesktopWebRPackageSource(
                    config.storage,
                    second.generation,
                );
                await assert.rejects(async () => {
                    wrongGeneration.update(attached.revision);
                    wrongGeneration.current();
                    return wrongGeneration.readArchive(digest);
                });
            } finally {
                peer.close();
            }

            const detached = await submit(
                'detach("package:vscoderfixture", unload = TRUE); stopifnot(!("package:vscoderfixture" %in% search()))',
            );
            assert.equal(
                (await wait(detached, 'finished')).data.state,
                'success',
                output(detached),
            );
            const retained = await current();
            assert.ok(retained.packages.some((item) => item.name === name));
            assert.ok(!retained.attached.includes(name));
            assert.ok(retained.revision > attached.revision);

            const removed = await submit('.libPaths(previous_libs)');
            assert.equal((await wait(removed, 'finished')).data.state, 'success', output(removed));
            assert.ok(!(await current()).packages.some((item) => item.name === name));
            await assert.rejects(async () => source.readArchive(digest));
        });
    });

    test('installs packages from the configured Wasm repository without replacing library or require', async () => {
        await withPackageRepository(async () => {
            const id = await submit(`local({
                pkg <- "vscoderfixture"
                lib <- tempfile()
                dir.create(lib)
                install.packages(pkgs = pkg, lib, quiet = TRUE)
                stopifnot(identical(library, base::library), identical(require, base::require),
                    identical(requireNamespace, base::requireNamespace))
                library(pkg, character.only = TRUE, lib.loc = lib)
                stopifnot(as.character(utils::packageVersion(pkg, lib.loc = lib)) == "1.0.0")
                .libPaths(c(lib, .libPaths()))
            })`);
            assert.equal((await wait(id, 'finished')).data.state, 'success', output(id));

            // An existing copy on the library search path cannot satisfy an explicit destination.
            const unavailable = await submit(`local({
                dest <- tempfile()
                dir.create(dest)
                install.packages("vscoderfixture", lib = dest, quiet = TRUE,
                    repos = paste0(getOption("webr_pkg_repos"), "/unavailable"))
            })`);
            assert.equal(
                (await wait(unavailable, 'finished')).data.state,
                'error',
                output(unavailable),
            );
            assert.match(
                output(unavailable),
                /Could not install vscoderfixture from the webR binary repositories/,
            );

            const absent = await submit('install.packages("missingfixture", quiet = TRUE)');
            assert.equal((await wait(absent, 'finished')).data.state, 'error');
            assert.match(
                output(absent),
                /Could not install missingfixture from the webR binary repositories/,
            );
        });
    });
});
