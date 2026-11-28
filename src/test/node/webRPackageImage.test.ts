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
            await assert.rejects(
                runtime.FS.writeFile('/session-library/fixture/snapshot', new Uint8Array([0])),
            );
        } finally {
            runtime?.close();
            await rm(root, { recursive: true, force: true });
        }
    });
});
