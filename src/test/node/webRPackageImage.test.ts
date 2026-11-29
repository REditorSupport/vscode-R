import * as assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import * as path from 'node:path';
import type { WebR } from 'webr';
import {
    capturePackageImage,
    mountPackageImage,
    packageImageBootstrap,
} from '../../webr/packageImage';
import { packageDigest } from '../../webr/packageContext';
import { WebRPackageCapture } from '../../webr/packageCapture';
import { prepareWebRViewers } from '../../webr/viewers';
import { prepareNodeWebR } from '../../webr/nodeRuntime';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

suite('webR read-only package images', function () {
    this.timeout(30000);
    test('shares the exact bytes independently of later edits, with validated paths and digest', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'r-image-'));
        let runtime: WebR | undefined;
        try {
            const baseUrl = await prepareNodeWebR(root, (stage) =>
                cp(path.dirname(require.resolve('webr')), stage, { recursive: true }),
            );
            const { WebR: Runtime } = await import('webr');
            runtime = new Runtime({ baseUrl, interactive: false });
            await runtime.init();
            await runtime.evalRVoid('webr::eval_js(script)', {
                env: { script: packageImageBootstrap },
            });
            await runtime.evalRVoid(`
                dir.create("/tmp/vscode-r-interactive")
                dir.create("/session-library")
                dir.create("/tmp/fixture/Meta", recursive=TRUE)
                writeLines("Package: fixture","/tmp/fixture/DESCRIPTION")
                saveRDS("metadata","/tmp/fixture/Meta/package.rds")
                writeBin(as.raw(0:255),"/tmp/fixture/snapshot")
            `);
            const pkg = { name: 'fixture', version: '1.0', path: '/tmp/fixture', stamp: 'fixture' };
            const bytes = await capturePackageImage(runtime, pkg);
            const archive = await packageDigest(bytes, webcrypto as Pick<Crypto, 'subtle'>);
            await assert.rejects(
                mountPackageImage(runtime, { ...pkg, archive: '0'.repeat(64) }, bytes),
                /invalid/i,
            );
            await assert.rejects(
                mountPackageImage(runtime, { ...pkg, name: '../outside', archive }, bytes),
                /invalid/i,
            );
            await runtime.evalRVoid('unlink("/tmp/fixture", recursive=TRUE)');
            await mountPackageImage(runtime, { ...pkg, archive }, bytes);
            assert.deepEqual(
                Array.from(await runtime.FS.readFile('/session-library/fixture/snapshot')),
                Array.from({ length: 256 }, (_, i) => i),
            );
            // Official webR package installs use a WORKERFS image. Its child
            // nodes may lack .mount even though they belong to this package.
            const mounted = await capturePackageImage(runtime, {
                ...pkg,
                path: '/session-library/fixture',
            });
            assert.equal(
                await packageDigest(mounted, webcrypto as Pick<Crypto, 'subtle'>),
                archive,
            );
            await assert.rejects(
                runtime.FS.writeFile('/session-library/fixture/snapshot', new Uint8Array([0])),
            );
        } finally {
            runtime?.close();
            await rm(root, { recursive: true, force: true });
        }
    });
    test('keeps unrelated packages visible and detects same-version in-place rebuilds', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'r-catalogue-'));
        let runtime: WebR | undefined;
        try {
            const baseUrl = await prepareNodeWebR(root, (stage) =>
                cp(path.dirname(require.resolve('webr')), stage, { recursive: true }),
            );
            const { WebR: Runtime } = await import('webr');
            runtime = new Runtime({ baseUrl, interactive: false });
            await runtime.init();
            await runtime.FS.mkdir('/tmp/vscode-r-interactive');
            await prepareWebRViewers(runtime);
            const warnings: string[] = [];
            const capture = new WebRPackageCapture(
                runtime,
                webcrypto as Pick<Crypto, 'randomUUID' | 'subtle'>,
                (message) => warnings.push(message),
            );
            await capture.start();
            await runtime.evalRVoid(`
                dir.create("/testlib")
                for (pkg in c("workingfixture","linkedfixture")) {
                    path <- file.path("/testlib", pkg)
                    dir.create(file.path(path, "Meta"), recursive=TRUE)
                    writeLines(c(paste("Package:", pkg), "Version: 1.0"), file.path(path,"DESCRIPTION"))
                    saveRDS(list(), file.path(path,"Meta","package.rds"))
                    writeLines("export(original)", file.path(path,"NAMESPACE"))
                }
                writeLines("outside", "/tmp/outside")
                stopifnot(file.symlink("/tmp/outside","/testlib/linkedfixture/extra"))
                .libPaths(c("/testlib", .libPaths()))
            `);
            const first = await capture.capture();
            const original = first?.context.packages.find(
                (p) => p.name === 'workingfixture',
            )?.archive;
            assert.ok(original);
            assert.equal(
                first?.context.packages.find((p) => p.name === 'linkedfixture')?.unavailable,
                true,
            );
            assert.equal(first?.archives.size, 1);
            assert.match(warnings[0], /linkedfixture/);
            await runtime.evalRVoid(
                'writeLines("export(replacement)", "/testlib/workingfixture/NAMESPACE")',
            );
            const changed = await capture.capture();
            const replacement = changed?.context.packages.find(
                (p) => p.name === 'workingfixture',
            )?.archive;
            assert.ok(replacement && replacement !== original);
            await runtime.evalRVoid('unlink("/testlib/workingfixture", recursive=TRUE)');
            const removed = await capture.capture();
            assert.ok(removed);
            assert.equal(
                removed.context.packages.some((p) => p.name === 'workingfixture'),
                false,
            );
            assert.equal(warnings.length, 1);
        } finally {
            runtime?.close();
            await rm(root, { recursive: true, force: true });
        }
    });
});
