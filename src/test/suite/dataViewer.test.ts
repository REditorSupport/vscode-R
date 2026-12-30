import * as assert from 'assert';
import * as vm from 'vm';
import type {
    ColDef,
    ColumnState,
    GridOptions,
    GridState,
    IFilterOptionDef,
    ITextFilterParams,
} from 'ag-grid-community';
import { getDataViewerScript } from '../../dataViewer';
import { gridColumnDefs, parseDescriptor } from '../../jdvAdapter';

interface SavedViewer {
    schema: string;
    gridState: GridState;
    floatingFilters: boolean;
    sizingMode?: 'fit' | 'content';
}

interface ViewerScript {
    prepareViewerColumns(columns: ColDef[]): string[];
    prepareViewerRows(rows: Record<string, unknown>[], fields: string[]): Record<string, unknown>[];
    getViewerGridOptions(pageSize: number): GridOptions;
    saveViewerState(): void;
    getAgTheme(): unknown;
    setViewerSizingMode(mode: 'fit' | 'content'): void;
}

function viewerScript(
    saved?: SavedViewer,
    gridState: GridState = {},
    light = false,
    pagination = true,
): {
    script: ViewerScript;
    stored: () => SavedViewer | undefined;
    appliedColumns: () => ColumnState[];
    contentSizingCalls: () => number;
} {
    let stored: SavedViewer | undefined;
    let appliedColumns: ColumnState[] = [];
    let contentSizingCalls = 0;
    const script = vm.runInNewContext(
        `${getDataViewerScript()}
        ({ prepareViewerColumns, prepareViewerRows, getViewerGridOptions, saveViewerState, getAgTheme, setViewerSizingMode })`,
        {
            vscode: {
                getState: () => saved,
                setState: (value: SavedViewer) => {
                    stored = value;
                },
            },
            gridApi: {
                getState: () => gridState,
                getGridOption: (key: string) => (key === 'pagination' ? pagination : undefined),
                getColumns: () => ['0', '1', '2'].map((colId) => ({ getColId: () => colId })),
                applyColumnState: ({ state }: { state: ColumnState[] }) => {
                    appliedColumns = state;
                },
                autoSizeAllColumns: () => {
                    contentSizingCalls++;
                },
            },
            document: {
                body: {
                    classList: {
                        contains: (name: string) => light && name === 'vscode-high-contrast-light',
                    },
                },
                createElement: () => ({ className: '', textContent: '' }),
                querySelector: () => ({ setAttribute: () => undefined }),
            },
            window: {
                agGrid: {
                    themeBalham: { withPart: (scheme: unknown) => scheme },
                    colorSchemeLight: 'light',
                    colorSchemeDark: 'dark',
                },
            },
        },
    ) as ViewerScript;
    return {
        script,
        stored: () => stored,
        appliedColumns: () => appliedColumns,
        contentSizingCalls: () => contentSizingCalls,
    };
}

const columns = (): ColDef[] => [
    { field: '0', headerName: ' ', type: 'numericColumn', filter: false, sortable: false },
    { field: '1', headerName: 'Name', type: 'textColumn', filter: 'agTextColumnFilter' },
    { field: '2', headerName: 'Value', type: 'numericColumn', filter: 'agNumberColumnFilter' },
];

suite('Data viewer', () => {
    test('shows clipped text and column metadata on hover or keyboard focus', () => {
        const viewer = viewerScript();
        const defs = columns();
        defs[1].headerTooltip = 'Name, class: [character], type: string';
        viewer.script.prepareViewerColumns(defs);
        const options = viewer.script.getViewerGridOptions(20);
        assert.strictEqual(options.tooltipTrigger, 'hoverOrFocus');
        assert.strictEqual(options.tooltipShowMode, 'auto');
        assert.strictEqual(options.enableControlTooltips, true);
        assert.strictEqual(defs[1].headerTooltip, 'Name, class: [character], type: string');
    });

    test('defaults to flexible widths and prevents content sizing on scroll and resize', () => {
        const viewer = viewerScript();
        viewer.script.prepareViewerColumns(columns());
        const options = viewer.script.getViewerGridOptions(500);
        assert.strictEqual(options.defaultColDef?.initialFlex, 1);
        assert.strictEqual(options.autoSizeStrategy, undefined);
        assert.strictEqual(viewer.contentSizingCalls(), 0);
    });

    test('content sizing runs only on request and switching back to fit restores flex', () => {
        const viewer = viewerScript();
        viewer.script.prepareViewerColumns(columns());
        viewer.script.getViewerGridOptions(500);
        viewer.script.setViewerSizingMode('content');
        assert.ok(viewer.appliedColumns().every((column) => column.flex === null));
        assert.strictEqual(viewer.contentSizingCalls(), 1);
        assert.strictEqual(viewer.stored()?.sizingMode, 'content');

        viewer.script.setViewerSizingMode('fit');
        assert.strictEqual(viewer.appliedColumns()[0].flex, null);
        assert.ok(
            viewer
                .appliedColumns()
                .slice(1)
                .every((column) => column.flex === 1),
        );
        assert.strictEqual(viewer.contentSizingCalls(), 1);
        assert.strictEqual(viewer.stored()?.sizingMode, 'fit');
    });

    test('old saved content widths do not disable the new default fit mode', () => {
        const first = viewerScript(undefined, {
            columnSizing: {
                columnSizingModel: [
                    { colId: '1', width: 70 },
                    { colId: '2', width: 80 },
                ],
            },
            columnVisibility: { hiddenColIds: ['2'] },
        });
        first.script.prepareViewerColumns(columns());
        first.script.saveViewerState();
        const saved = first.stored();
        assert.ok(saved);
        delete saved.sizingMode;
        delete saved.gridState.partialColumnState;
        const next = viewerScript(saved).script;
        next.prepareViewerColumns(columns());
        const options = next.getViewerGridOptions(500);
        assert.strictEqual(options.defaultColDef?.initialFlex, 1);
        assert.strictEqual(options.initialState?.columnSizing, undefined);
        assert.strictEqual(options.initialState?.partialColumnState, true);
        assert.strictEqual(
            options.initialState?.columnVisibility,
            saved.gridState.columnVisibility,
        );
        assert.ok(saved.gridState.columnSizing, 'restoring must not mutate the saved view');
    });

    test('restores the chosen sizing mode and its column widths or flex values', () => {
        for (const mode of ['fit', 'content'] as const) {
            const first = viewerScript(undefined, {
                columnSizing: {
                    columnSizingModel: [
                        { colId: '1', flex: mode === 'fit' ? 1 : undefined, width: 120 },
                    ],
                },
            });
            first.script.prepareViewerColumns(columns());
            first.script.setViewerSizingMode(mode);
            const saved = first.stored();
            const next = viewerScript(saved).script;
            next.prepareViewerColumns(columns());
            const options = next.getViewerGridOptions(500);
            assert.strictEqual(options.defaultColDef?.initialFlex, mode === 'fit' ? 1 : 0);
            assert.strictEqual(options.initialState?.columnSizing, saved?.gridState.columnSizing);
        }
    });

    test('restores sort, filters and layout only for the same R schema', () => {
        const state: GridState = {
            columnVisibility: { hiddenColIds: ['2'] },
            sort: { sortModel: [{ colId: '2', sort: 'desc' }] },
            filter: {
                filterModel: { '1': { filterType: 'text', type: 'contains', filter: 'apple' } },
            },
        };
        const first = viewerScript(undefined, state);
        first.script.prepareViewerColumns(columns());
        first.script.saveViewerState();
        const saved = first.stored();
        assert.ok(saved);
        saved.floatingFilters = true;

        const next = viewerScript(saved).script;
        next.prepareViewerColumns(columns());
        const options = next.getViewerGridOptions(500);
        assert.strictEqual(options.initialState?.filter, state.filter);
        assert.strictEqual(options.initialState?.sort, state.sort);
        assert.strictEqual(options.initialState?.columnVisibility, state.columnVisibility);
        assert.strictEqual(options.defaultColDef?.floatingFilter, true);

        const changes: ColDef[][] = [
            columns().map((column) =>
                column.field === '1' ? { ...column, headerName: 'Another variable' } : column,
            ),
            columns().map((column) =>
                column.field === '2' ? { ...column, type: 'textColumn' } : column,
            ),
            columns().reverse(),
            columns().slice(0, 2),
        ];
        for (const changed of changes) {
            const refreshed: ViewerScript = viewerScript(saved).script;
            refreshed.prepareViewerColumns(changed);
            assert.strictEqual(refreshed.getViewerGridOptions(500).initialState, undefined);
            assert.strictEqual(
                refreshed.getViewerGridOptions(500).defaultColDef?.floatingFilter,
                false,
            );
        }
    });

    test('refresh keeps page size without restoring row positions or selected rows', () => {
        const viewer = viewerScript(undefined, {
            pagination: { page: 12, pageSize: 200 },
            scroll: { top: 5000, left: 0 },
            rowSelection: ['42'],
        });
        viewer.script.prepareViewerColumns(columns());
        viewer.script.saveViewerState();
        const state = viewer.stored()?.gridState;
        assert.strictEqual(state?.pagination?.pageSize, 200);
        assert.strictEqual(state?.pagination?.page, undefined);
        assert.strictEqual(state?.scroll, undefined);
        assert.strictEqual(state?.rowSelection, undefined);
    });

    test('a reused continuous view takes a page size configured later', () => {
        // AG Grid keeps an internal page size even while pagination is disabled.
        const continuous = viewerScript(undefined, { pagination: { pageSize: 500 } }, false, false);
        continuous.script.prepareViewerColumns(columns());
        continuous.script.saveViewerState();
        const saved = continuous.stored();
        assert.ok(saved);

        const paged = viewerScript(saved).script;
        paged.prepareViewerColumns(columns());
        const options = paged.getViewerGridOptions(75);
        assert.strictEqual(options.pagination, true);
        assert.strictEqual(options.paginationPageSize, 75);
        // The restored state would take precedence over paginationPageSize.
        assert.strictEqual(options.initialState?.pagination, undefined);
    });

    test('uses native date, datetime, boolean and bigint types in both viewer modes', () => {
        const defs: ColDef[] = [
            ...columns(),
            { field: '3', type: 'dateColumn' },
            { field: '4', type: 'datetimeColumn' },
            { field: '5', type: 'booleanColumn' },
            { field: '6', type: 'bigintColumn' },
            { field: '7', type: 'textColumn', filter: false, sortable: false },
        ];
        const script = viewerScript().script;
        assert.deepStrictEqual(Array.from(script.prepareViewerColumns(defs)), ['6']);
        assert.strictEqual(defs[2].cellDataType, 'number');
        assert.strictEqual(defs[3].cellDataType, 'dateString');
        assert.strictEqual(defs[4].cellDataType, 'dateTimeString');
        assert.strictEqual(defs[4].filter, 'agDateColumnFilter');
        assert.strictEqual((defs[3].filterParams as { includeTime: boolean }).includeTime, false);
        assert.strictEqual((defs[4].filterParams as { includeTime: boolean }).includeTime, true);
        assert.strictEqual(defs[5].cellDataType, 'boolean');
        assert.strictEqual(defs[6].cellDataType, 'bigint');
        assert.strictEqual(defs[6].filter, 'agBigIntColumnFilter');
        assert.strictEqual(defs[7].filter, false);
        assert.strictEqual(defs[7].sortable, false);
        assert.strictEqual(defs[0].pinned, 'left');
        assert.strictEqual(defs[0].lockVisible, true);
    });

    test('keeps sequential Arrow numeric display strings precise and right aligned', () => {
        const descriptor = parseDescriptor({
            view: 'arrow-1',
            generation: 1,
            kind: 'grid',
            access: 'sequential',
            encoding: 'arrow-ipc',
            capabilities: { next: true },
            nrow: null,
            ncol: 1,
            max_page_rows: 100,
            columns: [
                {
                    position: 0,
                    name: 'precise',
                    type: 'g',
                    unsupported: null,
                    sortable: false,
                    filterable: false,
                },
            ],
        });
        const arrowColumns = gridColumnDefs(descriptor) as unknown as ColDef[];
        const viewer = viewerScript().script;
        viewer.prepareViewerColumns(arrowColumns);
        assert.strictEqual(arrowColumns[1].type, 'numericColumn');
        assert.strictEqual(arrowColumns[1].cellDataType, false);

        const displayValues = [
            '3.141592653589793238462643383279',
            '123456789012345678901234567890',
        ];
        const rows = viewer.prepareViewerRows(
            displayValues.map((value) => ({ '1': value })),
            [],
        );
        assert.deepStrictEqual(
            rows.map((row) => row['1']),
            displayValues,
        );

        const legacyNumeric: ColDef[] = [{ field: '2', type: 'numericColumn' }];
        viewer.prepareViewerColumns(legacyNumeric);
        assert.strictEqual(legacyNumeric[0].cellDataType, 'number');
    });

    test('keeps integer64 precision and missing values when loading rows', () => {
        const script = viewerScript().script;
        const rows = script.prepareViewerRows(
            [
                { '1': '9007199254740993', '2': '001' },
                { '1': '-9223372036854775807', '2': '' },
                { '1': null },
            ],
            ['1'],
        );
        assert.strictEqual(rows[0]['1'], 9007199254740993n);
        assert.strictEqual(rows[1]['1'], -9223372036854775807n);
        assert.strictEqual(rows[2]['1'], null);
        assert.strictEqual(rows[0]['2'], '001');
        assert.strictEqual(rows[1]['2'], '');
    });

    test('logical filters offer Reset and Apply with the original labels and a built-in Blank option', () => {
        const script = viewerScript().script;
        const defs: ColDef[] = [{ field: '1', type: 'booleanColumn' }];
        script.prepareViewerColumns(defs);
        const params = defs[0].filterParams as ITextFilterParams;
        assert.deepStrictEqual(Array.from(params.buttons ?? []), ['reset', 'apply']);
        assert.deepStrictEqual(
            Array.from(params.filterOptions ?? [], (option) =>
                typeof option === 'string' ? option : option.displayKey,
            ),
            ['empty', 'true', 'false', 'blank'],
        );
        assert.deepStrictEqual(
            Array.from(params.filterOptions ?? [], (option) =>
                typeof option === 'string' ? option : option.displayName,
            ),
            ['empty', 'True', 'False', 'blank'],
        );
        // Preserve AG Grid's "Choose one" and "Blank" labels.
        assert.strictEqual(script.getViewerGridOptions(500).localeText?.empty, undefined);
        assert.strictEqual(script.getViewerGridOptions(500).localeText?.blank, undefined);
    });

    for (const [key, expected] of [
        ['true', true],
        ['false', false],
    ] as const) {
        test(`logical ${key} filter matches only its value, excluding NA`, () => {
            const script = viewerScript().script;
            const defs: ColDef[] = [{ field: '1', type: 'booleanColumn' }];
            script.prepareViewerColumns(defs);
            const params = defs[0].filterParams as ITextFilterParams;
            const option = params.filterOptions?.find(
                (candidate): candidate is IFilterOptionDef =>
                    typeof candidate !== 'string' && candidate.displayKey === key,
            );
            assert.ok(option?.predicate);
            assert.strictEqual(option.numberOfInputs, 0);
            const predicate = option.predicate;
            const rows = script.prepareViewerRows(
                [true, false, null, undefined].map((value) => ({ '1': value })),
                [],
            );
            assert.deepStrictEqual(
                rows
                    .filter((row) => Reflect.apply(predicate, undefined, [[], row['1']]))
                    .map((row) => row['1']),
                [expected],
            );
        });
    }

    test('page-size choices are positive, sorted and unique, including restored sizes', () => {
        for (const pageSize of [0, 20, 50, 75, 500]) {
            const first = viewerScript(undefined, { pagination: { pageSize: 200 } });
            first.script.prepareViewerColumns(columns());
            first.script.saveViewerState();
            const script = viewerScript(first.stored()).script;
            script.prepareViewerColumns(columns());
            const options = script.getViewerGridOptions(pageSize);
            const expected = [...new Set([20, 50, 100, pageSize || 500, 200])].sort(
                (a, b) => a - b,
            );
            assert.deepStrictEqual(
                Array.from(options.paginationPageSizeSelector as number[]),
                expected,
            );
            assert.strictEqual(options.pagination, pageSize > 0);
        }
    });

    test('jdv columns offer only jdv operators and keep display text', () => {
        const viewer = viewerScript();
        const jdvColumns = [
            {
                field: '1',
                headerName: 'n',
                type: 'numericColumn',
                filter: 'agNumberColumnFilter',
                jdv: { filterOptions: ['equals', 'inRange'], naOptions: true, units: 'hours' },
            },
            {
                field: '2',
                headerName: 'i',
                type: 'bigintColumn',
                filter: 'agBigIntColumnFilter',
                jdv: { filterOptions: ['equals'], naOptions: false },
            },
            {
                field: '3',
                headerName: 'd',
                type: 'dateColumn',
                filter: 'agDateColumnFilter',
                jdv: { filterOptions: [], naOptions: true },
            },
            {
                field: '4',
                headerName: 'dt',
                type: 'datetimeColumn',
                filter: 'agDateColumnFilter',
                jdv: { filterOptions: ['equals', 'inRange'], naOptions: true },
            },
            {
                field: '5',
                headerName: 's',
                filter: 'agTextColumnFilter',
                jdv: { filterOptions: ['contains', 'jdvIsEmpty', 'jdvNotEmpty'], naOptions: true },
            },
            {
                field: '6',
                headerName: 'flag',
                type: 'booleanColumn',
                cellDataType: 'boolean',
                filter: 'agTextColumnFilter',
                jdv: { filterOptions: ['true', 'false'], naOptions: true },
            },
        ] as (ColDef & { jdv?: unknown })[];
        const bigintFields = viewer.script.prepareViewerColumns(jdvColumns);
        assert.strictEqual(bigintFields.length, 0);
        // Arrays created inside the vm context have a different prototype.
        const options = (column: ColDef) =>
            Array.from(
                (column.filterParams as { filterOptions: (string | { displayKey: string })[] })
                    .filterOptions,
                (option) => (typeof option === 'string' ? option : option.displayKey),
            );
        assert.deepStrictEqual(options(jdvColumns[0]), [
            'equals',
            'inRange',
            'jdvIsNa',
            'jdvNotNa',
        ]);
        assert.deepStrictEqual(options(jdvColumns[1]), ['equals']);
        // A first option without inputs would look selected without filtering.
        assert.deepStrictEqual(options(jdvColumns[2]), ['empty', 'jdvIsNa', 'jdvNotNa']);
        assert.deepStrictEqual(options(jdvColumns[4]), [
            'contains',
            'jdvIsEmpty',
            'jdvNotEmpty',
            'jdvIsNa',
            'jdvNotNa',
        ]);
        // Logical columns use R's TRUE, FALSE and NA rather than AG Grid's "blank".
        assert.deepStrictEqual(options(jdvColumns[5]), [
            'empty',
            'true',
            'false',
            'jdvIsNa',
            'jdvNotNa',
        ]);
        assert.strictEqual(jdvColumns[5].cellDataType, 'boolean');
        // The vm context's arrays are copied before comparison, as in options().
        const booleanOptions = (
            jdvColumns[5].filterParams as {
                filterOptions: {
                    displayKey: string;
                    displayName: string;
                    numberOfInputs: number;
                }[];
            }
        ).filterOptions.slice(1, 3);
        assert.deepStrictEqual(
            Array.from(booleanOptions, (option) => [
                option.displayKey,
                option.displayName,
                option.numberOfInputs,
            ]),
            [
                ['true', 'TRUE', 0],
                ['false', 'FALSE', 0],
            ],
        );
        assert.strictEqual(
            (jdvColumns[0].filterParams as { inRangeInclusive: boolean }).inRangeInclusive,
            true,
        );
        assert.strictEqual(
            (jdvColumns[0].filterParams as { filterPlaceholder: string }).filterPlaceholder,
            'Value (hours)',
        );
        assert.strictEqual(
            (jdvColumns[2].filterParams as { browserDatePicker: boolean }).browserDatePicker,
            true,
        );
        assert.strictEqual(
            (jdvColumns[2].filterParams as { includeTime: boolean }).includeTime,
            false,
        );
        assert.strictEqual(
            (jdvColumns[3].filterParams as { includeTime: boolean }).includeTime,
            true,
        );
        for (const column of jdvColumns.slice(0, 5)) {
            assert.strictEqual(column.cellDataType, undefined);
        }
        for (const column of jdvColumns) {
            assert.strictEqual(column.jdv, undefined);
        }
    });

    test('drillable jdv cells get an opening control only when they have a source row', () => {
        const viewer = viewerScript();
        const columns = [
            { field: '1', headerName: 'x', jdvDrill: 3 },
            { field: '2', headerName: 'y' },
        ] as (ColDef & { jdvDrill?: number })[];
        viewer.script.prepareViewerColumns(columns);
        assert.strictEqual(columns[0].jdvDrill, undefined);
        assert.strictEqual((columns[0].context as { drillColumn: number }).drillColumn, 3);
        const select = (column: ColDef, data: unknown, value: unknown) =>
            (
                column.cellRendererSelector as (
                    params: unknown,
                ) => { component: unknown } | undefined
            )({ data, value });
        const drill = select(columns[0], { __sourceRow: 7 }, '1 item');
        assert.strictEqual(typeof drill?.component, 'function');
        assert.strictEqual(
            select(columns[0], { __sourceRow: 7 }, null)?.component !== drill?.component,
            true,
        );
        assert.strictEqual(select(columns[0], {}, '1 item'), undefined);
        assert.strictEqual(select(columns[1], { __sourceRow: 7 }, 'v'), undefined);
    });

    test('high contrast light uses the light grid theme', () => {
        assert.strictEqual(viewerScript(undefined, {}, true).script.getAgTheme(), 'light');
        assert.strictEqual(viewerScript().script.getAgTheme(), 'dark');
    });
});
