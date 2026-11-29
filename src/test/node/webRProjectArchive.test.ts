import * as assert from 'node:assert/strict';
import {
    type ZipWriterAddDataOptions,
    ZipWriter,
    Uint8ArrayReader,
    Uint8ArrayWriter,
} from '@zip.js/zip.js/index-native.js';
import {
    decodeProject,
    encodeProject,
    PROJECT_FILE_LIMIT,
    type ProjectTree,
    validateProjectPath,
} from '../../webr/projectArchive';

const utf8 = (text: string) => new TextEncoder().encode(text);
const manifest = [
    'manifest.json',
    '{"format":1,"id":"demo-project","workingDirectory":"/project"}',
] as const;
type Member = readonly [string, string, ZipWriterAddDataOptions?];

async function zip(...members: Member[]): Promise<Uint8Array<ArrayBuffer>> {
    const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false, level: 0 });
    for (const [name, text, options] of members) {
        await writer.add(name, new Uint8ArrayReader(utf8(text)), options);
    }
    return writer.close();
}

suite('webR project ZIP format', () => {
    test('round-trips empty folders and files, binary data, dotted and Unicode names', async () => {
        const tree: ProjectTree = new Map();
        tree.set('深い', null);
        tree.set('深い/📈.dat', new Uint8Array([0, 255, 42]));
        tree.set('.Rprofile', utf8('message("project file")'));
        tree.set('empty text', new Uint8Array());
        tree.set('empty directory', null);
        tree.set('notes.txt', utf8('A line of text.\n'.repeat(512)));
        const encoded = await encodeProject(tree);
        assert.deepEqual(await decodeProject(encoded), tree);
        assert.deepEqual(await encodeProject(new Map([...tree].reverse())), encoded);
        assert.deepEqual(await decodeProject(await encodeProject(new Map())), new Map());
    });

    test('accepts version 1 prototype metadata and infers directories missing from the ZIP', async () => {
        const bytes = await zip(manifest, ['files/source/nested/fit.R', '42']);
        const tree = await decodeProject(bytes);
        assert.equal(tree.get('source'), null);
        assert.equal(tree.get('source/nested'), null);
        assert.deepEqual(tree.get('source/nested/fit.R'), utf8('42'));
    });

    test('rejects unreadable manifests, unknown entries and conflicting paths', async () => {
        for (const members of [
            [['files/script.R', '42']],
            [['manifest.json', 'invalid']],
            [['manifest.json', '{"format":2}']],
            [manifest, ['unknown.txt', '42']],
            [manifest, ['files/A', '1'], ['files/a', '2']],
            [manifest, ['files/caf\u00e9/x', '1'], ['files/cafe\u0301/y', '2']],
            [manifest, ['files/one', '1'], ['files/one/two', '2']],
            [manifest, ['files/link', 'target', { unixMode: 0o120777 }]],
        ] satisfies Member[][]) {
            await assert.rejects(decodeProject(await zip(...members)));
        }
        for (const path of [
            '/data',
            '../outside',
            'nested/../data',
            'C:/temp',
            'a\\b',
            'a//b',
            'aux.txt',
            'dir/NUL',
            'tail.',
            'q?',
            'a\x00b',
        ]) {
            assert.throws(() => validateProjectPath(path), /Invalid webR project path/);
        }
    });

    test('checks both the member CRC and declared expansion before returning file bytes', async () => {
        const bytes = await zip(manifest, ['files/probe', 'distinct-content-marker']);
        const content = Buffer.from(bytes).indexOf('distinct-content-marker');
        assert.notEqual(content, -1);
        const corrupt = bytes.slice();
        corrupt[content] ^= 1;
        await assert.rejects(decodeProject(corrupt), /crc|signature/i);

        const duplicate = await zip(manifest, ['files/twinA', 'one'], ['files/twinB', 'two']);
        const changed = Buffer.from(duplicate);
        const encodedB = Buffer.from('files/twinB');
        for (let i = changed.indexOf(encodedB); i >= 0; i = changed.indexOf(encodedB, i + 1)) {
            changed[i + encodedB.length - 1] = 'A'.charCodeAt(0);
        }
        await assert.rejects(decodeProject(changed));

        const nameIndex = Buffer.from(bytes).lastIndexOf('files/probe');
        // The fixed central directory header precedes the final name.
        const header = nameIndex - 46;
        const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        assert.equal(data.getUint32(header, true), 0x02014b50);
        data.setUint32(header + 24, PROJECT_FILE_LIMIT + 1, true);
        await assert.rejects(decodeProject(bytes), /64 MiB/);
    });
});
