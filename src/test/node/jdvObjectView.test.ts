import * as assert from 'node:assert/strict';
import { objectViewFileName, objectViewText, parseObjectDescriptor } from '../../jdvAdapter';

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
            language: undefined,
            truncated: true,
        });
    });

    test('rejects descriptors that break the object view rules', () => {
        const invalid: Record<string, unknown>[] = [
            descriptor({ access: 'random' }),
            descriptor({ access: undefined }),
            descriptor({ encoding: 'arrow-ipc' }),
            descriptor({ generation: 0 }),
            descriptor({ representations: [] }),
            descriptor({ representations: [{ ...source, type: 'source' }] }),
            descriptor({ representations: [{ ...source, type: 'Jdv.Source' }] }),
            descriptor({ representations: [source, { ...source, data: 'again' }] }),
            descriptor({ representations: [{ ...source, data: 1 }] }),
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

    test('names the editor tab from the title', () => {
        assert.equal(objectViewFileName('f', 'r'), 'f.R');
        assert.equal(objectViewFileName('x$method', 'r'), 'x$method.R');
        assert.equal(objectViewFileName('a/b:c', 'python'), 'a_b_c');
        assert.equal(objectViewFileName('`+`', undefined, true), '`+` (truncated)');
        assert.equal(objectViewFileName('..', 'r'), 'View.R');
        assert.equal(objectViewFileName('x'.repeat(120)).length, 101);
    });
});
