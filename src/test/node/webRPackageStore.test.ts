import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    DesktopWebRPackageSource,
    DesktopWebRPackageStore,
} from '../../interactive/webRPackageStore';
import type { WebRPackageContext } from '../../webr/packageContext';

suite('private desktop webR package snapshots', () => {
    test('publishes only complete verified revisions and pins each worker to its own last observation', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'r-package-snapshot-'));
        try {
            const store = new DesktopWebRPackageStore(root, 'generation-a');
            const source = new DesktopWebRPackageSource(root, 'generation-a');
            const first = source.forWorker(),
                second = source.forWorker();
            const bytes = new TextEncoder().encode('test package image');
            const digest = createHash('sha256').update(bytes).digest('hex');
            const initial: WebRPackageContext = {
                libraryId: 'library',
                revision: 1,
                packages: [],
                attached: [],
            };
            store.stage(initial, new Map());
            await store.publish();
            source.update(1);
            assert.deepEqual(first.current(), initial);

            const installed = {
                ...initial,
                revision: 2,
                packages: [{ name: 'fixture', version: '1.0', archive: digest }],
            };
            store.stage(installed, new Map([[digest, new Uint8Array([99])]]));
            await assert.rejects(store.publish(), /invalid.*archive/i);
            assert.deepEqual(second.current(), initial);
            store.stage(installed, new Map([[digest, bytes]]));
            await store.publish();
            source.update(2);
            assert.deepEqual(first.current(), installed);
            assert.deepEqual(await first.readArchive(digest), bytes);

            const removed = { ...initial, revision: 3 };
            store.stage(removed, new Map());
            await store.publish();
            source.update(3);
            assert.deepEqual(second.current(), removed);
            await assert.rejects(second.readArchive(digest), /unknown/i);
            // A worker may still be asynchronously opening the previous revision.
            assert.deepEqual(await first.readArchive(digest), bytes);
            const content = path.join(root, 'generation-a', 'webr-packages', digest + '.gz');
            await fs.writeFile(content, 'unrelated contents');
            await assert.rejects(first.readArchive(digest), /checksum/i);
            assert.deepEqual(first.current(), removed);
            await assert.rejects(first.readArchive(digest), /unknown/i);
            assert.throws(
                () => new DesktopWebRPackageSource(root, '../another-session'),
                /identifier/i,
            );
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });
});
