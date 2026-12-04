import * as assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { WebR } from 'webr';
import { prepareNodeWebR } from '../../webr/nodeRuntime';
import { packageDigest } from '../../webr/packageContext';
import {
    capturePackageImage,
    packageImageBootstrap,
    privatePackageDigest,
    sessionPackageDigest,
} from '../../webr/packageImage';
import { prepareWebRViewers } from '../../webr/viewers';

suite('webR private namespace build identity', function () {
    this.timeout(30000);
    test('uses exact installed file contents across library paths, compression levels and same-version rebuilds', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'r-namespace-'));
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
            await runtime.evalRVoid('webr::eval_js(script)', {
                env: { script: packageImageBootstrap },
            });
            await runtime.evalRVoid(`
                dir.create("/installed")
                stopifnot(file.copy(getNamespaceInfo(asNamespace("jsonlite"),"path"), "/installed", recursive=TRUE))
            `);
            const pkg = {
                name: 'jsonlite',
                version: 'same',
                path: '/installed/jsonlite',
                stamp: '',
            };
            const expected = await privatePackageDigest(runtime, pkg.name);
            const original = await capturePackageImage(runtime, pkg);
            const zip = new Uint8Array(gzipSync(gunzipSync(original), { level: 1 }));
            const id = await packageDigest(zip, globalThis.crypto);
            assert.equal(await sessionPackageDigest(zip, id), expected);
            await assert.rejects(
                sessionPackageDigest(zip, '0'.repeat(64)),
                /Invalid webR session package image/,
            );
            await runtime.evalRVoid(
                'writeLines("export(altered)", "/installed/jsonlite/NAMESPACE")',
            );
            const rebuilt = await capturePackageImage(runtime, pkg);
            assert.notEqual(
                await sessionPackageDigest(
                    rebuilt,
                    await packageDigest(rebuilt, globalThis.crypto),
                ),
                expected,
            );
        } finally {
            runtime?.close();
            await rm(root, { recursive: true, force: true });
        }
    });
});
