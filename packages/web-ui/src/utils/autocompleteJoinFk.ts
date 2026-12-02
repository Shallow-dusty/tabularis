import type {TypedCommandCaller} from '@/api/contract';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import type {ForeignKey} from '@/types/schema';
import {getReferencedSchema} from './foreignKeys';
import {
    getQuoteChar,
    isPostgresDialect,
    quoteIdentifier,
    quoteIdentifierIfNeeded,
} from './identifiers';
import {optionsFor} from './sqlSplitter';
import {scanToken} from './sqlSplitter/tokenizer';
import {normalizeDriverToDialect} from './sqlSnippets';
import {resolveSqlSyntax} from './sqlSyntax';

type Driver = string | DriverCapabilities | PluginManifest | null | undefined;
type SqlToken = {text: string; kind: 'word' | 'identifier' | 'other'; start: number};

type JoinTable = {
    name: string;
    schema?: string;
    qualifier: string;
    qualifierKey: string;
};

type JoinContext = {joined: JoinTable; prior: JoinTable[]; cteKeys: ReadonlySet<string>};

type JoinSuggestion = {label: string; detail: string};

const BARE_IDENTIFIER = /[\p{L}_][\p{L}\p{N}_$]*/uy;
const CLAUSE_ENDS = new Set([
    'WHERE',
    'GROUP',
    'HAVING',
    'ORDER',
    'LIMIT',
    'OFFSET',
    'FETCH',
    'WINDOW',
    'QUALIFY',
    'RETURNING',
    'FOR',
    'SET',
]);
const RELATION_ENDS = new Set([
    ...CLAUSE_ENDS,
    'JOIN',
    'INNER',
    'LEFT',
    'RIGHT',
    'FULL',
    'CROSS',
    'OUTER',
    'NATURAL',
    'ON',
    'USING',
]);

/** Keep tokens in the cursor's statement and enclosing parenthesis scopes.
 * Completed groups are opaque: their FROMs and CTEs belong to other queries. */
function tokensAtCursor(sql: string, driver: Driver): SqlToken[][] {
    const base = optionsFor(
        driver && typeof driver === 'object'
            ? resolveSqlSyntax(driver)
            : normalizeDriverToDialect(driver),
    );
    const quote = getQuoteChar(driver);
    const quotes = [
        {
            open: quote,
            close: quote === '[' ? ']' : quote,
            kind: 'identifier' as const,
            doubleClose: true,
        },
        ...base.quotes.filter((rule) => rule.open !== quote),
    ];
    const options = {...base, quotes};
    const stack: SqlToken[][] = [[]];
    const state = {delimiter: ';', lineLeading: false};
    for (let pos = 0; pos < sql.length;) {
        const token = scanToken(sql, pos, options, state);
        if (!token) break;
        const text = sql.slice(pos, pos + token.length);
        const frame = stack[stack.length - 1];
        if (token.kind === 'delimiter') {
            stack.splice(0, stack.length, []);
        } else if (token.kind === 'string') {
            const rule = quotes.find(({open}) => text.startsWith(open));
            if (
                rule?.kind === 'identifier' &&
                text.length >= rule.open.length + rule.close.length &&
                text.endsWith(rule.close)
            ) {
                frame.push({
                    kind: 'identifier',
                    start: pos,
                    text: text
                        .slice(rule.open.length, -rule.close.length)
                        .replaceAll(rule.close + rule.close, rule.close),
                });
            } else {
                frame.push({kind: 'other', text: '', start: pos});
            }
        } else if (token.kind === 'data') {
            if (text === '(') {
                frame.push({kind: 'other', text: '(', start: pos});
                stack.push([]);
            } else if (text === ')' && stack.length > 1) {
                stack.pop();
            } else {
                BARE_IDENTIFIER.lastIndex = pos;
                const word = token.length === 1 ? BARE_IDENTIFIER.exec(sql)?.[0] : undefined;
                if (word) {
                    frame.push({kind: 'word', text: word, start: pos});
                    pos += word.length;
                    continue;
                }
                frame.push({kind: 'other', text, start: pos});
            }
        }
        pos += token.length;
    }
    return stack;
}

const keyword = (token: SqlToken | undefined) =>
    token?.kind === 'word' ? token.text.toUpperCase() : '';
const identifier = (token: SqlToken | undefined) => token?.kind !== 'other' && Boolean(token?.text);
const symbol = (token: SqlToken | undefined, value: string) =>
    token?.kind === 'other' && token.text === value;

const foldAscii = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

function joinNames(driver: Driver) {
    const dialect =
        driver && typeof driver === 'object'
            ? (resolveSqlSyntax(driver).dialect ??
              (isPostgresDialect(driver) ? 'postgres' : 'generic'))
            : normalizeDriverToDialect(driver);
    // Parsed SQL names may need folding before the catalog lookup. Metadata is
    // already a resolved name: only SQLite compares both spellings without ASCII case.
    const nameOf = (token: SqlToken): string => {
        if (token.kind === 'identifier') return token.text;
        if (dialect === 'oracle') return token.text.toUpperCase();
        if (dialect === 'postgres') return foldAscii(token.text);
        return token.text;
    };
    const nameKey = dialect === 'sqlite' ? foldAscii : (name: string) => name;
    // Default SQLite table identity to main without changing the schema sent to metadata RPCs.
    const defaultSchema = dialect === 'sqlite' ? 'main' : undefined;
    const schemaKey = (schema: string | undefined) =>
        schema === undefined ? defaultSchema : nameKey(schema);
    const tableKey = ({schema, name}: Pick<JoinTable, 'schema' | 'name'>) =>
        JSON.stringify([schemaKey(schema), nameKey(name)]);
    return {dialect, nameOf, nameKey, schemaKey, tableKey};
}

/** Read CTE names with the same dialect tokenizer and name rules as JOIN operands. */
function visibleCteKeys(frames: SqlToken[][], {nameOf, nameKey}: ReturnType<typeof joinNames>) {
    const keys = new Set<string>();
    for (const frame of frames) {
        for (let i = 0; i < frame.length; i++) {
            if (keyword(frame[i]) !== 'WITH') continue;
            let cursor = i + 1;
            const isRecursive = keyword(frame[cursor]) === 'RECURSIVE';
            if (isRecursive) cursor++;
            while (identifier(frame[cursor])) {
                const name = nameOf(frame[cursor++]);
                // A parenthesis token represents an entire column list or CTE body.
                if (symbol(frame[cursor], '(')) cursor++;
                if (keyword(frame[cursor++]) !== 'AS') break;
                if (keyword(frame[cursor]) === 'NOT') cursor++;
                if (keyword(frame[cursor]) === 'MATERIALIZED') cursor++;
                if (!symbol(frame[cursor++], '(')) break;
                // An open body is the last token of its enclosing frame. Only
                // a recursive CTE is visible within its own body.
                if (isRecursive || cursor < frame.length) keys.add(nameKey(name));
                if (!symbol(frame[cursor++], ',')) break;
            }
        }
    }
    return keys;
}

/** Recognize only the empty predicate after JOIN … ON, not a partly typed condition. */
export function parseJoinOnContext(sql: string, driver: Driver): JoinContext | undefined {
    const trailingOn = /\bON\s+$/i.exec(sql);
    if (!trailingOn) return;

    const frames = tokensAtCursor(sql, driver);
    const tokens = frames[frames.length - 1];
    const onIndex = tokens.length - 1;
    if (keyword(tokens[onIndex]) !== 'ON' || tokens[onIndex].start !== trailingOn.index) return;

    const names = joinNames(driver);
    const {nameOf, nameKey} = names;

    const relationAt = (start: number) => {
        let cursor = start;
        if (keyword(tokens[cursor]) === 'ONLY') cursor++;
        if (!identifier(tokens[cursor]) || RELATION_ENDS.has(keyword(tokens[cursor]))) return;
        let table = tokens[cursor++];
        let schema: string | undefined;
        if (symbol(tokens[cursor], '.') && identifier(tokens[cursor + 1])) {
            schema = nameOf(table);
            table = tokens[cursor + 1];
            cursor += 2;
        }
        // A function, subquery or three-part name is not a supported table operand.
        if (symbol(tokens[cursor], '(') || symbol(tokens[cursor], '.')) return;
        let qualifier = table;
        const hasAs = keyword(tokens[cursor]) === 'AS';
        if (hasAs) cursor++;
        if (identifier(tokens[cursor]) && !RELATION_ENDS.has(keyword(tokens[cursor]))) {
            qualifier = tokens[cursor++];
        } else if (hasAs) {
            return;
        }
        return {
            table: {
                name: nameOf(table),
                schema,
                qualifier:
                    qualifier.kind === 'identifier'
                        ? quoteIdentifier(qualifier.text, driver)
                        : qualifier.text,
                qualifierKey: nameKey(nameOf(qualifier)),
            },
            end: cursor,
        };
    };

    let prior: JoinTable[] = [];
    let inFrom = false;
    for (let i = 0; i < onIndex; i++) {
        const word = keyword(tokens[i]);
        if (
            word === 'UNION' ||
            word === 'INTERSECT' ||
            word === 'EXCEPT' ||
            CLAUSE_ENDS.has(word)
        ) {
            inFrom = false;
            prior = [];
        } else if (word === 'FROM' && keyword(tokens[i - 1]) !== 'DISTINCT' && !inFrom) {
            inFrom = true;
            const base = relationAt(i + 1);
            if (base) {
                prior.push(base.table);
                i = base.end - 1;
            }
        } else if (inFrom && word === 'JOIN') {
            const relation = relationAt(i + 1);
            if (!relation) continue;
            if (relation.end === onIndex) {
                return prior.length > 0
                    ? {joined: relation.table, prior, cteKeys: visibleCteKeys(frames, names)}
                    : undefined;
            }
            prior.push(relation.table);
            i = relation.end - 1;
        } else if (inFrom && symbol(tokens[i], ',')) {
            // An explicit JOIN binds more tightly than a comma-separated FROM list.
            const base = relationAt(i + 1);
            prior = base ? [base.table] : [];
            if (base) i = base.end - 1;
        }
    }
    return;
}

/** Build one suggestion per constraint, not one per row of FK metadata. */
export function buildJoinForeignKeySuggestions(
    {joined, prior}: Pick<JoinContext, 'joined' | 'prior'>,
    metadata: (table: JoinTable) => readonly ForeignKey[],
    driver: Driver,
): JoinSuggestion[] {
    const {nameKey, schemaKey, tableKey} = joinNames(driver);
    const result: JoinSuggestion[] = [];
    const counts = new Map<string, number>();
    for (const table of [joined, ...prior]) {
        counts.set(table.qualifierKey, (counts.get(table.qualifierKey) ?? 0) + 1);
    }
    if (counts.get(joined.qualifierKey) !== 1) return result;

    const addMatches = (from: JoinTable, to: JoinTable, joinedIsSource: boolean) => {
        const groups = new Map<string, ForeignKey[]>();
        for (const fk of metadata(from)) {
            const group = groups.get(fk.name) ?? [];
            group.push(fk);
            groups.set(fk.name, group);
        }
        const targetName = nameKey(to.name);
        const targetSchema = schemaKey(to.schema);
        for (const [name, rows] of groups) {
            if (
                !rows.every(
                    (fk) =>
                        fk.column_name &&
                        fk.ref_column &&
                        nameKey(fk.ref_table) === targetName &&
                        schemaKey(getReferencedSchema(fk, from.schema)) === targetSchema,
                )
            )
                continue;
            if (rows.every((row) => row.seq_in_fk != null)) {
                rows.sort((a, b) => (a.seq_in_fk ?? 0) - (b.seq_in_fk ?? 0));
            }
            const label = rows
                .map((fk) => {
                    const source = `${from.qualifier}.${quoteIdentifierIfNeeded(fk.column_name, driver)}`;
                    const target = `${to.qualifier}.${quoteIdentifierIfNeeded(fk.ref_column, driver)}`;
                    return joinedIsSource ? `${source} = ${target}` : `${target} = ${source}`;
                })
                .join(' AND ');
            result.push({label, detail: `${name} · ${from.qualifier} → ${to.qualifier}`});
        }
    };
    for (const previous of prior) {
        if (counts.get(previous.qualifierKey) !== 1) continue;
        // For a self-join, treat the new alias as the referenced row (e.g. a manager).
        if (tableKey(previous) !== tableKey(joined)) addMatches(joined, previous, true);
        addMatches(previous, joined, false);
    }
    return result;
}

const FK_DEADLINE_MS = 5_000;
const SUGGESTION_BUDGET_MS = 150;
const CACHE_TTL_MS = 5 * 60_000;
const EMPTY_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 50;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
    let timer: number | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<undefined>((resolve) => {
                timer = window.setTimeout(resolve, ms);
            }),
        ]);
    } finally {
        window.clearTimeout(timer);
    }
}

/** One cache per provider registration: connection/database are fixed and a
 * schema/table refresh replaces the registration. Late responses only update
 * that old cache, never the new provider's. */
export function createJoinForeignKeyCompleter(
    client: TypedCommandCaller,
    connectionId: string,
    database: string | null | undefined,
    schema: string | null | undefined,
    driver: Driver,
) {
    const {dialect, nameKey, tableKey} = joinNames(driver);
    const capabilities =
        driver && typeof driver === 'object'
            ? 'capabilities' in driver
                ? driver.capabilities
                : driver
            : undefined;
    const mainOnlyFkMetadata = dialect === 'sqlite' && capabilities?.schemas === false;
    // Without schema support the autocomplete namespace can be a database filename.
    const activeSchema = mainOnlyFkMetadata ? undefined : schema || undefined;
    const cached = new Map<string, {rows: ForeignKey[]; until: number}>();
    const pending = new Map<string, Promise<ForeignKey[]>>();

    function get(table: JoinTable): Promise<ForeignKey[]> {
        const key = tableKey(table);
        const hit = cached.get(key);
        if (hit && Date.now() < hit.until) return Promise.resolve(hit.rows);
        cached.delete(key);
        const request = pending.get(key);
        if (request) return request;

        const load = Promise.resolve()
            .then(() =>
                withTimeout(
                    client.call(
                        'get_foreign_keys',
                        {
                            connectionId,
                            tableName: table.name,
                            ...(table.schema ? {schema: table.schema} : {}),
                            ...(database ? {database} : {}),
                        },
                        {deadlineMs: FK_DEADLINE_MS},
                    ),
                    FK_DEADLINE_MS,
                ),
            )
            .catch(() => undefined)
            .then((response) => {
                // A short negative TTL keeps unsupported or temporarily unavailable
                // metadata from causing an RPC on every completion trigger.
                const rows = Array.isArray(response) ? response : [];
                cached.set(key, {
                    rows,
                    until: Date.now() + (rows.length ? CACHE_TTL_MS : EMPTY_TTL_MS),
                });
                if (cached.size > MAX_CACHE_ENTRIES) {
                    const oldest = cached.keys().next();
                    if (!oldest.done) cached.delete(oldest.value);
                }
                return rows;
            })
            .finally(() => pending.delete(key));
        pending.set(key, load);
        return load;
    }

    return async (context: JoinContext): Promise<JoinSuggestion[]> => {
        // Schema-less SQLite metadata can return main's FK for a same-named attached table.
        const canReadForeignKeys = (table: JoinTable) =>
            (Boolean(table.schema) || !context.cteKeys.has(nameKey(table.name))) &&
            (!mainOnlyFkMetadata ||
                table.schema === undefined ||
                foldAscii(table.schema) === 'main');
        if (!canReadForeignKeys(context.joined)) return [];
        const scoped = (table: JoinTable) => ({
            ...table,
            schema: table.schema ?? activeSchema,
        });
        const joined = scoped(context.joined);
        const prior = context.prior.filter(canReadForeignKeys).map(scoped);
        if (prior.length === 0) return [];

        // Metadata loads in parallel with regular columns, with a short UI budget.
        // Let slower calls warm the cache for the next trigger instead of stalling
        // the completion list. Use any tables that completed within the budget.
        const available = new Map<string, ForeignKey[]>();
        await withTimeout(
            Promise.all(
                [joined, ...prior].map(async (table) => {
                    available.set(tableKey(table), await get(table));
                }),
            ),
            SUGGESTION_BUDGET_MS,
        );
        return buildJoinForeignKeySuggestions(
            {joined, prior},
            (table) => available.get(tableKey(table)) ?? [],
            driver,
        );
    };
}
