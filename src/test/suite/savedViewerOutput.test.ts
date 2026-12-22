import * as assert from 'assert';
import { DISPLAY_MIME, InteractiveSerializer } from '../../interactive/notebook';

suite('Saved Interactive output migration', () => {
    test('converts legacy previews item by item and saves the migrated output', () => {
        const serializer = new InteractiveSerializer();
        const output = (data: unknown) => ({
            items: [
                { mime: DISPLAY_MIME, data: Buffer.from(JSON.stringify(data)).toString('base64') },
            ],
        });
        const input = Buffer.from(
            JSON.stringify({
                version: 1,
                cells: [
                    {
                        kind: 2,
                        value: 'x',
                        language: 'r',
                        metadata: {},
                        outputs: [
                            output({
                                kind: 'table',
                                viewId: 'old-table',
                                sourceRows: 100,
                                columns: [{ field: 'a', headerName: '<Column>' }],
                                formattedColumns: { a: ['1.20'] },
                                rows: [{ a: 1.2 }],
                            }),
                            output({
                                kind: 'list',
                                viewId: 'old-list',
                                children: [{ label: '<name>', str: 'List of 2' }],
                            }),
                            output({ kind: 'list', listView: 'text', printedText: 'R output' }),
                            output({
                                kind: 'table',
                                tableView: 'text',
                                // Only the note that older versions appended is replaced.
                                printedText:
                                    '  a\n1 [Snapshot: first 1 of 2 rows. Open Data viewer for the full table.]\n[Snapshot: first 1,000 of 2,000 rows. Open Data viewer for the full table.]\n',
                            }),
                            output({ kind: 'table', viewId: 'missing' }),
                            output({ kind: 'table', handleId: 'modern', rows: [] }),
                        ],
                    },
                ],
            }),
        );
        const migrated = serializer.deserializeNotebook(input);
        const read = (index: number) =>
            Buffer.from(migrated.cells[0].outputs![index].items[0].data).toString();
        assert.match(read(0), /first 1 of 100 rows/);
        assert.match(read(0), /&lt;Column&gt;[\s\S]*<td data-raw-value="1.2">1\.20<\/td>/);
        assert.match(read(1), /<li>&lt;name&gt; List of 2<\/li>/);
        assert.strictEqual(read(2), 'R output');
        assert.strictEqual(
            read(3),
            '  a\n1 [Snapshot: first 1 of 2 rows. Open Data viewer for the full table.]\n[Snapshot: first 1,000 of 2,000 rows. Run this cell again to browse the full table.]\n',
        );
        assert.match(read(4), /Run this cell again/);
        assert.deepStrictEqual(JSON.parse(read(5)) as unknown, {
            kind: 'table',
            handleId: 'modern',
            rows: [],
        });
        const saved = serializer.serializeNotebook(migrated);
        assert.deepStrictEqual(
            serializer.serializeNotebook(serializer.deserializeNotebook(saved)),
            saved,
        );
    });
    test('keeps saved values and every original representation across a resave', () => {
        const serializer = new InteractiveSerializer();
        const encode = (text: string) => Buffer.from(text).toString('base64');
        const output = (custom: string, text: string) => ({
            items: [
                { mime: DISPLAY_MIME, data: encode(custom) },
                { mime: 'text/plain', data: encode(text) },
            ],
        });
        const table = JSON.stringify({
            kind: 'table',
            columns: [{ field: 'x', headerName: 'x' }],
            formattedColumns: { x: ['3.142'] },
            rows: [{ x: 3.14159265358979 }],
        });
        const html = { mime: 'text/html', data: encode('<b>original</b>') };
        const plain = { mime: 'text/plain', data: encode('fallback') };
        const stale =
            '  x\n1 3.142\n[Snapshot: first 1 of 2 rows. Open Data viewer for the full table.]\n';
        const input = Buffer.from(
            JSON.stringify({
                version: 1,
                cells: [
                    {
                        kind: 2,
                        value: 'x',
                        language: 'r',
                        metadata: {},
                        outputs: [
                            output(
                                JSON.stringify({
                                    kind: 'table',
                                    columns: [{ field: 'x', headerName: 'x' }],
                                    formattedColumns: { x: ['3.142'] },
                                    rows: [{ x: 3.14159265358979 }],
                                }),
                                '1 rows\n[{"x": 3.14159265358979}]',
                            ),
                            output('{', 'R output that survived'),
                            output(
                                JSON.stringify({
                                    kind: 'table',
                                    tableView: 'text',
                                    printedText: stale,
                                }),
                                stale,
                            ),
                            output(
                                JSON.stringify({ kind: 'list', printedText: 'R printed <list>' }),
                                'Different fallback',
                            ),
                            // An existing HTML alternative, before or after the legacy item.
                            { items: [{ mime: DISPLAY_MIME, data: encode(table) }, html, plain] },
                            { items: [html, { mime: DISPLAY_MIME, data: encode(table) }, plain] },
                            output(
                                JSON.stringify({
                                    kind: 'list',
                                    children: [{ label: 'a' }],
                                    next_start: 2,
                                }),
                                'list fallback',
                            ),
                        ],
                    },
                ],
            }),
        );
        const resaved = serializer.deserializeNotebook(
            serializer.serializeNotebook(serializer.deserializeNotebook(input)),
        );
        const outputs = resaved.cells[0].outputs!.map((output) =>
            output.items.map((item) => [item.mime, Buffer.from(item.data).toString()]),
        );
        const preview = 'Saved data preview. Run the cell again to explore the data.';
        const converted = outputs[0][0][1];
        assert.match(converted, /<td data-raw-value="3.14159265358979">3\.142<\/td>/);
        assert.deepStrictEqual(outputs, [
            [
                ['text/html', converted],
                ['text/plain', preview],
            ],
            [['text/plain', '1 rows\n[{"x": 3.14159265358979}]']],
            [
                [
                    'text/plain',
                    'This saved output could not be read. Run this cell again to recreate it.',
                ],
            ],
            [['text/plain', 'R output that survived']],
            // The printout replaces only the identical original fallback.
            [
                [
                    'text/plain',
                    '  x\n1 3.142\n[Snapshot: first 1 of 2 rows. Run this cell again to browse the full table.]\n',
                ],
            ],
            [['text/plain', 'R printed <list>']],
            [['text/plain', 'Different fallback']],
            [
                ['text/html', converted],
                ['text/plain', preview],
            ],
            [
                ['text/html', '<b>original</b>'],
                ['text/plain', 'fallback'],
            ],
            [
                ['text/html', converted],
                ['text/plain', preview],
            ],
            [
                ['text/html', '<b>original</b>'],
                ['text/plain', 'fallback'],
            ],
            [
                [
                    'text/html',
                    '<ul><li>a</li></ul><p>Saved preview: first 1 entries. Run this cell again to see the rest.</p>',
                ],
                ['text/plain', preview],
            ],
            [['text/plain', 'list fallback']],
        ]);
    });
});
