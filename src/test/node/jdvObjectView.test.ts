import * as assert from 'node:assert/strict';
import {
    objectViewFileName,
    objectViewLanguage,
    objectViewReplaces,
    objectViewText,
    parseObjectDescriptor,
} from '../../jdvAdapter';

const source = {
    type: 'jdv.source',
    media_type: 'text/plain',
    data: 'function(x) x + 1',
    metadata: { language: 'r' },
};

function descriptor(fields: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        view: 'v-3',
        generation: 1,
        title: 'f',
        reason: 'register',
        kind: 'object',
        access: 'snapshot',
        encoding: 'jdv-json',
        representations: [source],
        ...fields,
    };
}

suite('jdv object views', () => {
    test('parses a snapshot and shows its first plain text representation', () => {
        const parsed = parseObjectDescriptor(
            descriptor({
                parent: 'v-1',
                representations: [
                    { type: 'example.chart', media_type: 'image/png', data: { bytes: 1 } },
                    source,
                    { type: 'jdv.text', media_type: 'text/plain', data: 'a closure' },
                ],
            }),
        );
        assert.equal(parsed.title, 'f');
        assert.equal(parsed.parent, 'v-1');
        assert.deepEqual(objectViewText(parsed), {
            text: 'function(x) x + 1',
            type: 'jdv.source',
            language: 'r',
            truncated: false,
        });
    });

    test('accepts unknown types and metadata as plain text', () => {
        const parsed = parseObjectDescriptor(
            descriptor({
                title: null,
                representations: [
                    {
                        type: 'example.note',
                        media_type: 'text/plain',
                        data: '<b>not markup</b>',
                        metadata: { truncated: true, other: [1] },
                    },
                ],
            }),
        );
        assert.equal(parsed.title, null);
        assert.deepEqual(objectViewText(parsed), {
            text: '<b>not markup</b>',
            type: 'example.note',
            language: undefined,
            truncated: true,
        });
    });

    test('accepts media types up to the length jdv produces', () => {
        const longest = `${'a'.repeat(127)}/${'b'.repeat(127)}`;
        const other = { type: 'example.data', data: null };
        assert.doesNotThrow(() =>
            parseObjectDescriptor(
                descriptor({ representations: [source, { ...other, media_type: longest }] }),
            ),
        );
        assert.throws(() =>
            parseObjectDescriptor(
                descriptor({ representations: [source, { ...other, media_type: `${longest}b` }] }),
            ),
        );
    });

    test('rejects descriptors that break the object view rules', () => {
        const invalid: Record<string, unknown>[] = [
            descriptor({ access: 'random' }),
            descriptor({ access: undefined }),
            descriptor({ encoding: 'arrow-ipc' }),
            descriptor({ generation: 0 }),
            descriptor({ capabilities: { refresh: 1 } }),
            descriptor({ representations: [] }),
            descriptor({ representations: [{ ...source, type: 'source' }] }),
            descriptor({ representations: [{ ...source, type: 'Jdv.Source' }] }),
            descriptor({ representations: [source, { ...source, data: 'again' }] }),
            descriptor({ representations: [{ ...source, data: 1 }] }),
            descriptor({ representations: [source, { ...source, media_type: '???' }] }),
            descriptor({ representations: [{ ...source, media_type: 'Text/Plain' }] }),
            descriptor({
                representations: [{ ...source, media_type: 'text/plain; charset=utf-8' }],
            }),
            descriptor({ representations: [{ type: 'jdv.source', media_type: 'text/plain' }] }),
            descriptor({ representations: [{ ...source, metadata: { language: '' } }] }),
            descriptor({ representations: [{ ...source, metadata: { language: 'r lang' } }] }),
            descriptor({ representations: [{ ...source, metadata: { truncated: 'yes' } }] }),
            descriptor({
                representations: [{ type: 'example.chart', media_type: 'image/png', data: 1 }],
            }),
        ];
        for (const value of invalid) {
            assert.throws(() => parseObjectDescriptor(value), JSON.stringify(value));
        }
    });

    test('names the editor tab from the title and the shown representation', () => {
        const r = { text: '', type: 'jdv.source', language: 'r', truncated: false };
        const text = { text: '', type: 'jdv.text', truncated: false };
        assert.equal(objectViewFileName('f', r), 'f.R');
        assert.equal(objectViewFileName('x$method', r), 'x$method.R');
        assert.equal(objectViewFileName('a/b:c', text), 'a_b_c.txt');
        assert.equal(objectViewLanguage(r), 'r');
        assert.equal(objectViewLanguage(text), 'plaintext');
        // Only R source is shown as R, and a title cannot choose another language.
        assert.equal(objectViewFileName('f', { ...r, type: 'example.code' }), 'f.txt');
        assert.equal(objectViewFileName('note.js', text), 'note.js.txt');
        assert.equal(
            objectViewFileName('`+`', { ...text, truncated: true }),
            '`+` (truncated).txt',
        );
        assert.equal(objectViewFileName('..', r), 'View.R');
        // A long title is cut between code points, so it stays valid in a URI.
        const long = objectViewFileName(`${'x'.repeat(99)}\u{1F600}y`, text);
        assert.equal(long, `${'x'.repeat(99)}\u{1F600}….txt`);
        assert.doesNotThrow(() => encodeURIComponent(long));
    });

    test('replaces only a newer generation of a panel of the same connection', () => {
        const peer = {};
        assert.equal(objectViewReplaces({ peer, generation: 1 }, peer, 2), true);
        assert.equal(objectViewReplaces({ peer, generation: 2 }, peer, 2), false);
        assert.equal(objectViewReplaces({ peer, generation: 2 }, peer, 1), false);
        // View ids repeat across R connections.
        assert.equal(objectViewReplaces({ peer, generation: 1 }, {}, 2), false);
    });
});
