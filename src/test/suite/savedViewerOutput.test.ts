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
    test('keeps saved values and the original plain-text fallback across a resave', () => {
        const serializer = new InteractiveSerializer();
        const encode = (text: string) => Buffer.from(text).toString('base64');
        const output = (custom: string, text: string) => ({
            items: [
                { mime: DISPLAY_MIME, data: encode(custom) },
                { mime: 'text/plain', data: encode(text) },
            ],
        });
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
                        ],
                    },
                ],
            }),
        );
        const resaved = serializer.deserializeNotebook(
            serializer.serializeNotebook(serializer.deserializeNotebook(input)),
        );
        const texts = (index: number) =>
            resaved.cells[0].outputs![index].items.map((item) => ({
                mime: item.mime,
                text: Buffer.from(item.data).toString(),
            }));
        assert.match(texts(0)[0].text, /<td data-raw-value="3.14159265358979">3\.142<\/td>/);
        assert.deepStrictEqual(texts(0)[1], {
            mime: 'text/plain',
            text: '1 rows\n[{"x": 3.14159265358979}]',
        });
        assert.deepStrictEqual(texts(1), [{ mime: 'text/plain', text: 'R output that survived' }]);
        assert.deepStrictEqual(
            texts(2).filter((item) => item.mime === 'text/plain'),
            [
                {
                    mime: 'text/plain',
                    text: '  x\n1 3.142\n[Snapshot: first 1 of 2 rows. Run this cell again to browse the full table.]\n',
                },
            ],
        );
        assert.deepStrictEqual(texts(3), [
            { mime: 'text/html', text: '<pre>R printed &lt;list&gt;</pre>' },
            { mime: 'text/plain', text: 'Different fallback' },
        ]);
    });
});
