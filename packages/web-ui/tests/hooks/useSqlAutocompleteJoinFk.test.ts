import type {Monaco} from '@monaco-editor/react';
import {renderHook} from '@testing-library/react';
import type {editor, languages} from 'monaco-editor';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {useDatabase} from '@/hooks/useDatabase';
import {useSqlAutocompleteRegistration} from '@/hooks/useSqlAutocompleteRegistration';
import {clearAutocompleteCache} from '@/utils/autocomplete';

const client = vi.hoisted(() => ({call: vi.fn()}));
const {call} = client;
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => client}));
vi.mock('@/hooks/useDatabase');

const capabilities = {
    schemas: true,
    file_based: false,
    folder_based: false,
    single_database: false,
    no_connection_required: false,
    sql_dialect: 'postgres' as const,
    identifier_quote: '"',
};
const tables = [{name: 'orders'}, {name: 'customers'}];
const state = {
    tables,
    activeSchema: 'public',
    activeDatabaseName: 'primary',
    activeDriver: 'plugin-pg',
    activeCapabilities: capabilities,
    schemaDataMap: {},
    databaseDataMap: {},
    nestedDatabaseDataMap: {},
    selectedDatabases: [],
} as ReturnType<typeof useDatabase>;

const joinSql = 'SELECT * FROM orders o\nJOIN customers c ON ';
const fk = (tableName: string, column = 'customer_id', ref_schema?: string) =>
    tableName === 'orders'
        ? [
              {
                  name: 'orders_customer',
                  column_name: column,
                  ref_table: 'customers',
                  ref_column: 'id',
                  ref_schema,
              },
          ]
        : [];

const fkRequests = () =>
    call.mock.calls
        .filter(([command]) => command === 'get_foreign_keys')
        .map(([, request]) => request);
const labels = (suggestions: languages.CompletionItem[]) => suggestions.map(({label}) => label);

function setup(
    initialProps: {connectionId: string; database: string; schema: string | null} = {
        connectionId: 'c1',
        database: 'primary',
        schema: 'public',
    },
) {
    let provider: languages.CompletionItemProvider;
    const monaco = {
        languages: {
            CompletionItemKind: {Field: 1, Keyword: 2, Class: 3},
            registerCompletionItemProvider: vi.fn(
                (_language: string, value: languages.CompletionItemProvider) => {
                    provider = value;
                    return {dispose: vi.fn()};
                },
            ),
        },
    } as unknown as Monaco;
    const {rerender} = renderHook(
        ({connectionId, ...scope}) =>
            useSqlAutocompleteRegistration(connectionId, {...scope, monaco}),
        {initialProps},
    );

    async function complete(sql = joinSql) {
        const lines = sql.split('\n');
        const position = {lineNumber: lines.length, column: lines[lines.length - 1].length + 1};
        const offset = (lineNumber: number, column: number) =>
            lines.slice(0, lineNumber - 1).reduce((length, line) => length + line.length + 1, 0) +
            column -
            1;
        const model = {
            getValue: () => sql,
            getOffsetAt: () => sql.length,
            getWordUntilPosition: () => ({
                word: '',
                startColumn: position.column,
                endColumn: position.column,
            }),
            getValueInRange: ({
                startLineNumber,
                startColumn,
                endLineNumber,
                endColumn,
            }: Parameters<editor.ITextModel['getValueInRange']>[0]) =>
                sql.slice(offset(startLineNumber, startColumn), offset(endLineNumber, endColumn)),
        } as unknown as editor.ITextModel;
        const result = await provider.provideCompletionItems(
            model,
            position as Parameters<languages.CompletionItemProvider['provideCompletionItems']>[1],
            {triggerKind: 0},
            {isCancellationRequested: false, onCancellationRequested: vi.fn()},
        );
        return result?.suggestions ?? [];
    }

    return {rerender, complete};
}

function setupSqlite(schemas = false) {
    vi.mocked(useDatabase).mockReturnValue({
        ...state,
        activeSchema: null,
        activeDatabaseName: '/fixtures/primary.sqlite',
        activeDriver: 'embedded-plugin',
        activeCapabilities: {
            ...capabilities,
            file_based: true,
            schemas,
            sql_dialect: 'sqlite',
        },
    });
    return setup({connectionId: 'c1', database: 'primary', schema: null});
}

describe('JOIN FK completion through the SQL registration hook', () => {
    beforeEach(() => {
        call.mockReset();
        clearAutocompleteCache();
        vi.mocked(useDatabase).mockReturnValue(state);
        call.mockImplementation(async (command: string, {tableName}: {tableName: string}) =>
            command === 'get_foreign_keys' ? fk(tableName) : [{name: 'id', data_type: 'int'}],
        );
    });

    afterEach(() => vi.useRealTimers());

    it('inserts the full predicate at the cursor and deduplicates concurrent and repeat requests', async () => {
        const {complete} = setup();
        const [first, second] = await Promise.all([complete(), complete()]);
        const predicate = first.find(({label}) => label === 'c.id = o.customer_id');
        expect(predicate).toMatchObject({
            insertText: 'c.id = o.customer_id',
            detail: 'orders_customer · o → c',
            range: {startLineNumber: 2, endLineNumber: 2, startColumn: 21, endColumn: 21},
        });
        expect(second).toContainEqual(predicate);
        expect(await complete()).toContainEqual(predicate);
        expect(fkRequests()).toEqual([
            {connectionId: 'c1', database: 'primary', schema: 'public', tableName: 'customers'},
            {connectionId: 'c1', database: 'primary', schema: 'public', tableName: 'orders'},
        ]);
    });

    it('isolates connection, database and schema and refreshes on a new schema snapshot', async () => {
        call.mockImplementation(
            async (
                command: string,
                scope: {connectionId: string; tableName: string; database: string; schema: string},
            ) =>
                command === 'get_foreign_keys'
                    ? fk(scope.tableName, `${scope.connectionId}_${scope.database}_${scope.schema}`)
                    : [],
        );
        const {complete, rerender} = setup();
        expect(labels(await complete())).toContain('c.id = o.c1_primary_public');
        rerender({connectionId: 'c2', database: 'primary', schema: 'public'});
        expect(labels(await complete())).toContain('c.id = o.c2_primary_public');
        rerender({connectionId: 'c2', database: 'secondary', schema: 'public'});
        expect(labels(await complete())).toContain('c.id = o.c2_secondary_public');
        rerender({connectionId: 'c2', database: 'secondary', schema: 'archive'});
        expect(labels(await complete())).toContain('c.id = o.c2_secondary_archive');
        expect(fkRequests()).toHaveLength(8);

        call.mockImplementation(async (command: string, {tableName}: {tableName: string}) =>
            command === 'get_foreign_keys' ? fk(tableName, 'new_customer_id') : [],
        );
        vi.mocked(useDatabase).mockReturnValue({
            ...state,
            schemaDataMap: {archive: {tables: [...tables]}},
        } as typeof state);
        rerender({connectionId: 'c2', database: 'secondary', schema: 'archive'});
        const refreshed = labels(await complete());
        expect(refreshed).toContain('c.id = o.new_customer_id');
        expect(refreshed).not.toContain('c.id = o.c2_secondary_archive');
        expect(fkRequests()).toHaveLength(10);
    });

    it('separates explicitly qualified names in different schemas within the same registration', async () => {
        const {complete} = setup();
        expect(labels(await complete())).toContain('c.id = o.customer_id');
        expect(
            labels(await complete('SELECT * FROM archive.orders o JOIN archive.customers c ON ')),
        ).toContain('c.id = o.customer_id');
        expect(fkRequests()).toHaveLength(4);
        expect(fkRequests().map(({schema}) => schema)).toEqual([
            'public',
            'public',
            'archive',
            'archive',
        ]);
    });

    it('does not read FK metadata outside empty JOIN ON or for an unqualified CTE operand', async () => {
        const {complete} = setup();
        expect(labels(await complete('SELECT * FROM '))).toContain('orders');
        expect(labels(await complete('SELECT * FROM orders o JOIN customers c ON c.'))).toContain(
            'id',
        );
        await complete(
            'WITH customers AS (SELECT 1 AS id) SELECT * FROM orders o JOIN customers c ON ',
        );
        expect(fkRequests()).toEqual([]);
        expect(
            labels(
                await complete(
                    'WITH customers AS (SELECT 1 AS id) SELECT * FROM orders o JOIN public.customers c ON ',
                ),
            ),
        ).toContain('c.id = o.customer_id');
    });

    it.each([
        ['sqlite', 'WITH RECURSIVE customers', 'c.n+1', true],
        ['sqlite', 'WITH customers', '2', false],
        ['postgres', 'WITH RECURSIVE "Customers"', 'c.n+1', false],
        ['postgres', 'WITH RECURSIVE "customers"', 'c.n+1', true],
    ] as const)(
        'resolves %s %s inside its own body',
        async (dialect, declaration, projection, shadowed) => {
            const {complete} = dialect === 'sqlite' ? setupSqlite() : setup();
            const sql = `${declaration}(n) AS (VALUES (1) UNION ALL SELECT ${projection} FROM orders o JOIN customers c ON `;
            const predicates = (await complete(sql))
                .filter(({label}) => typeof label === 'string' && label.includes(' = '))
                .map(({label}) => label);
            if (shadowed) {
                expect(predicates).toEqual([]);
                expect(fkRequests()).toEqual([]);
            } else {
                expect(predicates).toEqual(['c.id = o.customer_id']);
                expect(fkRequests().map(({tableName}) => tableName)).toEqual([
                    'customers',
                    'orders',
                ]);
            }
        },
    );

    it('reuses SQLite main FK metadata across spellings while keeping aux separate', async () => {
        const {complete} = setupSqlite();
        const predicate = 'c.id = o.customer_id';
        for (const tables of [
            'orders o JOIN main.customers c',
            'main.orders o JOIN customers c',
            'main.orders o JOIN main.customers c',
        ]) {
            expect(labels(await complete(`SELECT * FROM ${tables} ON `))).toContain(predicate);
        }
        expect(fkRequests()).toEqual([
            {connectionId: 'c1', database: 'primary', schema: 'main', tableName: 'customers'},
            {connectionId: 'c1', database: 'primary', tableName: 'orders'},
        ]);

        for (const source of ['main.orders', 'orders']) {
            const result = labels(
                await complete(`SELECT * FROM ${source} o JOIN aux.customers c ON `),
            );
            expect(result).not.toContain(predicate);
        }
        expect(fkRequests()).toHaveLength(2);
    });

    it.each([false, true])('completes an attached SQLite JOIN with schemas=%s', async (schemas) => {
        const {complete} = setupSqlite(schemas);
        const result = labels(
            await complete('SELECT * FROM aux.orders o JOIN aux.customers c ON '),
        );
        const predicates = result.filter(
            (label) => typeof label === 'string' && label.includes(' = '),
        );
        expect.soft(predicates).toEqual(schemas ? ['c.id = o.customer_id'] : []);
        expect(result).toEqual(expect.arrayContaining(['id', 'AND']));
        const tables = schemas ? ['customers', 'orders'] : [];
        expect(fkRequests()).toEqual(
            tables.map((tableName) => ({
                connectionId: 'c1',
                database: 'primary',
                schema: 'aux',
                tableName,
            })),
        );
    });

    it('keeps the active schema for a SQLite-dialect plugin with schema support', async () => {
        vi.mocked(useDatabase).mockReturnValue({
            ...state,
            activeSchema: 'aux',
            activeDriver: 'embedded-plugin',
            activeCapabilities: {...capabilities, sql_dialect: 'sqlite'},
        });
        const {complete} = setup({connectionId: 'c1', database: 'primary', schema: null});
        expect(labels(await complete('SELECT * FROM orders o JOIN aux.customers c ON '))).toContain(
            'c.id = o.customer_id',
        );
        expect(fkRequests().map(({schema}) => schema)).toEqual(['aux', 'aux']);
    });

    it('matches SQLite ASCII case variants in both directions without changing SQL spelling', async () => {
        vi.mocked(useDatabase).mockReturnValue({
            ...state,
            activeDriver: 'embedded-plugin',
            activeCapabilities: {...capabilities, schemas: false, sql_dialect: 'sqlite'},
        });
        call.mockImplementation(async (command: string, {tableName}: {tableName: string}) =>
            command === 'get_foreign_keys' && (tableName === 'orders' || tableName === 'ORDERS')
                ? [...fk('orders'), {...fk('orders')[0], name: 'orders_other', ref_table: 'Café'}]
                : [],
        );
        const {complete} = setup({connectionId: 'c1', database: 'primary', schema: ''});
        expect(labels(await complete('SELECT * FROM orders o JOIN CUSTOMERS ON '))).toContain(
            'CUSTOMERS.id = o.customer_id',
        );
        expect(labels(await complete('SELECT * FROM "CuStOmErS" JOIN ORDERS o ON '))).toContain(
            'o.customer_id = "CuStOmErS".id',
        );
        expect(fkRequests().map(({tableName}) => tableName)).toEqual(['CUSTOMERS', 'orders']);
        expect(labels(await complete('SELECT * FROM orders o JOIN "CAFé" c ON '))).toContain(
            'c.id = o.customer_id',
        );
        expect(labels(await complete('SELECT * FROM orders o JOIN "CAFÉ" c ON '))).not.toContain(
            'c.id = o.customer_id',
        );
    });

    it.each([
        {cte: 'CUSTOMERS', target: 'customers', shadowed: true},
        {cte: 'customers', target: '"customers"', shadowed: true},
        {cte: '"customers"', target: 'CUSTOMERS', shadowed: true},
        {cte: '"Customers"', target: 'customers', shadowed: false},
        {cte: 'customers', target: '"Customers"', shadowed: false},
        {cte: '"Customers"', target: '"Customers"', shadowed: true},
        {cte: 'customers AS (SELECT 1 AS id), "Customers"', target: 'customers', shadowed: true},
    ])('resolves PostgreSQL CTE $cte against $target', async ({cte, target, shadowed}) => {
        // Simulate two distinct catalog tables; either would offer a predicate if not shadowed.
        call.mockImplementation(async (command: string, {tableName}: {tableName: string}) =>
            command === 'get_foreign_keys'
                ? [
                      ...fk(tableName),
                      ...fk(tableName, 'quoted_customer_id').map((row) => ({
                          ...row,
                          name: 'orders_quoted_customer',
                          ref_table: 'Customers',
                      })),
                  ]
                : [],
        );
        const {complete} = setup();
        const result = labels(
            await complete(
                `WITH ${cte} AS (SELECT 1 AS id) SELECT * FROM orders o JOIN ${target} c ON `,
            ),
        );
        if (shadowed) {
            expect(fkRequests()).toEqual([]);
            expect(result).not.toContain('c.id = o.customer_id');
            expect(result).not.toContain('c.id = o.quoted_customer_id');
        } else {
            const [column, other] =
                target === '"Customers"'
                    ? ['quoted_customer_id', 'customer_id']
                    : ['customer_id', 'quoted_customer_id'];
            expect(result).toContain(`c.id = o.${column}`);
            expect(result).not.toContain(`c.id = o.${other}`);
        }
    });

    it('matches SQLite CTE names case-insensitively but not qualified relations', async () => {
        vi.mocked(useDatabase).mockReturnValue({
            ...state,
            activeDriver: 'embedded-plugin',
            activeCapabilities: {...capabilities, schemas: false, sql_dialect: 'sqlite'},
        });
        const {complete} = setup({connectionId: 'c1', database: 'primary', schema: ''});
        const prefix = 'WITH [CuSTOMERS](id) AS (SELECT 1) SELECT * FROM orders o JOIN ';
        expect(labels(await complete(`${prefix}CUSTOMERS c ON `))).not.toContain(
            'c.id = o.customer_id',
        );
        expect(fkRequests()).toEqual([]);
        expect(
            labels(
                await complete(
                    'WITH [CuSTOMERS] AS (SELECT 1 AS id) SELECT * FROM MAIN.orders o JOIN main.customers c ON ',
                ),
            ),
        ).toContain('c.id = o.customer_id');
        expect(fkRequests().map(({tableName}) => tableName)).toEqual(['customers', 'orders']);
    });

    it('sees outer CTEs in a nested JOIN but ignores a completed sibling CTE scope', async () => {
        const {complete} = setup();
        const predicate = 'c.id = o.customer_id';
        expect(
            labels(
                await complete(`WITH customers AS (SELECT 1 AS id)
            SELECT * FROM t WHERE EXISTS (SELECT * FROM orders o JOIN customers c ON `),
            ),
        ).not.toContain(predicate);
        expect(fkRequests()).toEqual([]);
        expect(
            labels(
                await complete(`WITH wrapper AS (WITH customers AS (SELECT 1 AS id)
            SELECT * FROM customers) SELECT * FROM orders o JOIN customers c ON `),
            ),
        ).toContain(predicate);
    });

    it.each(['rejected', 'empty'] as const)(
        'retains normal completion when FK metadata is %s',
        async (mode) => {
            call.mockImplementation(async (command: string) => {
                if (command === 'get_columns') return [{name: 'id', data_type: 'int'}];
                if (mode === 'rejected') throw new Error('Unsupported');
                return [];
            });
            const {complete} = setup();
            const result = labels(await complete());
            expect(result).toContain('id');
            expect(result).not.toContain('c.id = o.customer_id');
            expect(await complete()).not.toHaveLength(0);
            expect(fkRequests()).toHaveLength(2);
        },
    );

    it('bounds the FK wait, leaves ordinary completion independent, and reuses a late success', async () => {
        vi.useFakeTimers();
        let resolveOrders!: (rows: ReturnType<typeof fk>) => void;
        const slowOrders = new Promise<ReturnType<typeof fk>>((resolve) => {
            resolveOrders = resolve;
        });
        call.mockImplementation(async (command: string, {tableName}: {tableName: string}) =>
            command === 'get_foreign_keys'
                ? tableName === 'orders'
                    ? slowOrders
                    : []
                : [{name: 'id', data_type: 'int'}],
        );
        const {complete} = setup();

        const waitingForJoin = complete();
        expect(labels(await complete('SELECT * FROM '))).toContain('orders');
        await vi.advanceTimersByTimeAsync(150);
        const early = labels(await waitingForJoin);
        expect(early).toContain('id');
        expect(early).not.toContain('c.id = o.customer_id');

        resolveOrders(fk('orders'));
        expect(labels(await complete())).toContain('c.id = o.customer_id');
        expect(fkRequests()).toHaveLength(2);
    });
});
