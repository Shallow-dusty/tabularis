import {describe, expect, it, vi} from 'vitest';
import type {TypedCommandCaller} from '@/api/contract';
import type {DriverCapabilities} from '@/types/plugins';
import type {ForeignKey} from '@/types/schema';
import {
    buildJoinForeignKeySuggestions,
    createJoinForeignKeyCompleter,
    parseJoinOnContext,
} from '@/utils/autocompleteJoinFk';

const pg = 'postgres';
const brackets: DriverCapabilities = {
    schemas: true,
    file_based: false,
    folder_based: false,
    single_database: false,
    no_connection_required: false,
    sql_dialect: 'mssql',
    identifier_quote: '[',
};

function fk(
    name: string,
    column: string,
    target: string,
    overrides: Partial<ForeignKey> = {},
): ForeignKey {
    return {name, column_name: column, ref_table: target, ref_column: 'id', ...overrides};
}

function suggestions(
    sql: string,
    metadata: Record<string, ForeignKey[]>,
    driver: string | DriverCapabilities = pg,
) {
    const context = parseJoinOnContext(sql, driver);
    if (!context) throw new Error(`Expected a JOIN ON context: ${sql}`);
    return buildJoinForeignKeySuggestions(
        context,
        ({schema, name}) => metadata[schema ? `${schema}.${name}` : name] ?? [],
        driver,
    );
}

const orders = {orders: [fk('orders_customer', 'customer_id', 'customers')]};

describe('createJoinForeignKeyCompleter', () => {
    it.each([
        [false, 'aux.orders o JOIN aux.customers c', false, []],
        [false, '"AuX".orders o JOIN "AuX".customers c', false, []],
        [false, 'orders o JOIN "MaIn".customers c', true, ['MaIn', undefined]],
        [
            false,
            'aux.other a JOIN orders o ON a.id = o.id JOIN main.customers c',
            true,
            ['main', undefined],
        ],
        [true, 'aux.orders o JOIN aux.customers c', true, ['aux', 'aux']],
    ] as const)(
        'with schemas=%s completes %s',
        async (schemas, join, matches, requestedSchemas) => {
            const driver: DriverCapabilities = {
                ...brackets,
                schemas,
                file_based: true,
                sql_dialect: 'sqlite',
                identifier_quote: '"',
            };
            // A schema-less driver's metadata lookup ignores the requested schema.
            const call = vi.fn(
                async (_command: string, {tableName}: {tableName: string; schema?: string}) =>
                    tableName === 'orders' ? orders.orders : [],
            );
            const client = {call} as unknown as TypedCommandCaller;
            const context = parseJoinOnContext(`SELECT * FROM ${join} ON `, driver);
            if (!context) throw new Error(`Expected a JOIN ON context: ${join}`);
            const complete = createJoinForeignKeyCompleter(client, 'c1', null, null, driver);
            const expected = matches
                ? [{label: 'c.id = o.customer_id', detail: 'orders_customer · o → c'}]
                : [];

            expect.soft(await complete(context)).toEqual(expected);
            expect(call.mock.calls.map(([, {schema}]) => schema)).toEqual(requestedSchemas);
        },
    );
});

describe('parseJoinOnContext', () => {
    it.each(['', 'INNER', 'LEFT', 'RIGHT', 'FULL OUTER', 'CROSS', 'OUTER'])(
        'finds %s JOIN and its aliases across lines',
        (modifier) => {
            const sql = `SELECT * FROM public.orders AS o\n${modifier} JOIN public.customers c\nON\n    `;
            expect(parseJoinOnContext(sql, pg)).toMatchObject({
                joined: {name: 'customers', schema: 'public', qualifier: 'c'},
                prior: [{name: 'orders', schema: 'public', qualifier: 'o'}],
            });
        },
    );

    it('keeps only physical operands before the cursor in the current query scope', () => {
        const sql = `SELECT * FROM old; SELECT * FROM outer_table WHERE EXISTS (
            SELECT * FROM orders o JOIN customers c ON (c.id = o.customer_id)
            JOIN addresses a ON `;
        expect(parseJoinOnContext(sql, pg)).toMatchObject({
            joined: {name: 'addresses', qualifier: 'a'},
            prior: [
                {name: 'orders', qualifier: 'o'},
                {name: 'customers', qualifier: 'c'},
            ],
        });
    });

    it.each([
        ['WITH RECURSIVE customers', 'c.n+1', true],
        ['WITH customers', '2', false],
        ['WITH RECURSIVE "Customers"', 'c.n+1', false],
        ['WITH RECURSIVE "customers"', 'c.n+1', true],
    ] as const)('resolves customers inside %s', (declaration, projection, shadowed) => {
        const sql = `${declaration}(n) AS (VALUES (1) UNION ALL SELECT ${projection} FROM orders o JOIN customers c ON `;
        const context = parseJoinOnContext(sql, pg);
        expect(context?.cteKeys.has('customers')).toBe(shadowed);
    });

    it.each([
        'SELECT * FROM orders ',
        'SELECT * FROM orders JOIN customers ',
        'SELECT * FROM orders JOIN customers ON',
        'SELECT * FROM orders JOIN customers ON c.',
        'SELECT * FROM orders JOIN customers ON (c.id = o.customer_id) ',
        "SELECT 'FROM orders JOIN customers ON ",
        'SELECT $$ FROM orders JOIN customers ON ',
        'SELECT * FROM orders /* JOIN customers ON ',
        'SELECT * FROM orders JOIN customers ON -- ON ',
        'SELECT * FROM orders JOIN customers using (id); ON ',
        'SELECT * FROM orders JOIN (SELECT * FROM customers) c ON ',
        'SELECT * FROM orders JOIN customers() c ON ',
        'SELECT * FROM orders WHERE something ON ',
        'SELECT * FROM orders JOIN customers USING ',
    ])('does not fetch at %s', (sql) => {
        expect(parseJoinOnContext(sql, pg)).toBeUndefined();
    });
});

describe('buildJoinForeignKeySuggestions', () => {
    it('suggests a key in both join directions with the new relation on the left', () => {
        expect(suggestions('SELECT * FROM orders o JOIN customers c ON ', orders)).toEqual([
            {label: 'c.id = o.customer_id', detail: 'orders_customer · o → c'},
        ]);
        expect(suggestions('SELECT * FROM customers c JOIN orders o ON ', orders)).toEqual([
            {label: 'o.customer_id = c.id', detail: 'orders_customer · o → c'},
        ]);
    });

    it('uses table names when aliases are absent and folds bare PostgreSQL names', () => {
        expect(suggestions('SELECT * FROM CUSTOMERS JOIN ORDERS ON ', orders)[0].label).toBe(
            'ORDERS.customer_id = CUSTOMERS.id',
        );
    });

    it('uses the new alias as the target in a self-referencing FK', () => {
        const employees = {employees: [fk('manager', 'manager_id', 'employees')]};
        expect(suggestions('SELECT * FROM employees e JOIN employees m ON ', employees)).toEqual([
            {label: 'm.id = e.manager_id', detail: 'manager · e → m'},
        ]);
        expect(suggestions('SELECT * FROM employees JOIN employees ON ', employees)).toEqual([]);
    });

    it('treats SQLite self-join tables and aliases as case-insensitive identities', () => {
        const rows = [fk('manager', 'manager_id', 'employees')];
        const metadata = {employees: rows, EMPLOYEES: rows};
        expect(
            suggestions('SELECT * FROM employees e JOIN EMPLOYEES m ON ', metadata, 'sqlite'),
        ).toEqual([{label: 'm.id = e.manager_id', detail: 'manager · e → m'}]);
        expect(
            suggestions('SELECT * FROM employees e JOIN EMPLOYEES "E" ON ', metadata, 'sqlite'),
        ).toEqual([]);
    });

    it.each([
        ['orders', 'main.customers', true],
        ['main.orders', 'customers', true],
        ['main.orders', 'main.customers', true],
        ['main.orders', 'aux.customers', false],
        ['orders', 'aux.customers', false],
    ] as const)(
        'matches SQLite %s → %s only in the referenced database',
        (source, target, matches) => {
            const metadata = {...orders, 'main.orders': orders.orders};
            expect(
                suggestions(`SELECT * FROM ${source} o JOIN ${target} c ON `, metadata, 'sqlite'),
            ).toEqual(
                matches ? [{label: 'c.id = o.customer_id', detail: 'orders_customer · o → c'}] : [],
            );
        },
    );

    it('treats an implicit and an explicit SQLite main table as a self-join', () => {
        const rows = [fk('manager', 'manager_id', 'employees')];
        const metadata = {employees: rows, 'main.employees': rows};
        expect(
            suggestions('SELECT * FROM employees e JOIN main.employees m ON ', metadata, 'sqlite'),
        ).toEqual([{label: 'm.id = e.manager_id', detail: 'manager · e → m'}]);
    });

    it('does not default an unqualified PostgreSQL FK target to main', () => {
        expect(suggestions('SELECT * FROM orders o JOIN main.customers c ON ', orders)).toEqual([]);
    });

    it('groups composite rows in key order and keeps separate keys and prior relations', () => {
        const matches = suggestions(
            'SELECT * FROM customers c JOIN users u ON c.owner = u.id JOIN orders o ON ',
            {
                customers: [fk('last_order', 'last_order_id', 'orders')],
                orders: [
                    fk('customer', 'tenant_id', 'customers', {
                        ref_column: 'tenant_id',
                        seq_in_fk: 2,
                    }),
                    fk('customer', 'customer_id', 'customers', {seq_in_fk: 1}),
                    fk('created_by', 'creator', 'users'),
                    fk('updated_by', 'updater', 'users'),
                ],
            },
        );
        expect(matches).toEqual([
            {
                label: 'o.customer_id = c.id AND o.tenant_id = c.tenant_id',
                detail: 'customer · o → c',
            },
            {label: 'o.id = c.last_order_id', detail: 'last_order · c → o'},
            {label: 'o.creator = u.id', detail: 'created_by · o → u'},
            {label: 'o.updater = u.id', detail: 'updated_by · o → u'},
        ]);
    });

    it('matches the referenced schema instead of a same-named table in another schema', () => {
        const metadata = {
            'sales.orders': [
                fk('orders_customer', 'customer_id', 'customers', {ref_schema: 'crm'}),
            ],
        };
        expect(
            suggestions('SELECT * FROM sales.orders o JOIN crm.customers c ON ', metadata)[0].label,
        ).toBe('c.id = o.customer_id');
        expect(
            suggestions('SELECT * FROM sales.orders o JOIN sales.customers c ON ', metadata),
        ).toEqual([]);
    });

    it('quotes plugin identifiers, escaped aliases and special-character columns', () => {
        const sql = 'SELECT * FROM [Shop].[Order Items] AS [line]]item] JOIN [Shop].[Customer] ON ';
        const metadata = {
            'Shop.Order Items': [fk('customer', 'customer-key', 'Customer', {ref_column: 'Order'})],
        };
        expect(suggestions(sql, metadata, brackets)[0].label).toBe(
            '[Customer].[Order] = [line]]item].[customer-key]',
        );
    });

    it('keeps a quoted PostgreSQL alias and quotes a mixed-case column', () => {
        const sql = 'SELECT * FROM "Order Items" AS "Sales" JOIN customers c ON ';
        expect(
            suggestions(sql, {'Order Items': [fk('customer', 'CustomerId', 'customers')]})[0].label,
        ).toBe('c.id = "Sales"."CustomerId"');
    });

    it('keeps legacy composite row order without ordinals and skips incomplete keys', () => {
        expect(
            suggestions('SELECT * FROM orders o JOIN customers c ON ', {
                orders: [
                    fk('legacy', 'id2', 'customers', {ref_column: 'ref2'}),
                    fk('legacy', 'id1', 'customers', {ref_column: 'ref1'}),
                    fk('incomplete', 'id1', 'customers', {ref_column: ''}),
                ],
            }).map(({label}) => label),
        ).toEqual(['c.ref2 = o.id2 AND c.ref1 = o.id1']);
    });

    it('offers nothing without FK metadata', () => {
        expect(suggestions('SELECT * FROM orders o JOIN customers c ON ', {})).toEqual([]);
    });
});
