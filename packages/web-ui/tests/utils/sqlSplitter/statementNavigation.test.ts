import {describe, expect, it} from 'vitest';
import {getStatementNavigation} from '@/utils/sqlSplitter/statementNavigation';

const sql = 'SELECT 1;\r\n\r\n  -- skip ;\r\n  /* also\r\n     skip */\t SELECT 2;\r\n-- tail';

describe('getStatementNavigation', () => {
    it.each([0, 3, 7, 8])('advances from statement offset %i to the next token', (offset) => {
        expect(getStatementNavigation(sql, offset, 'postgres')).toMatchObject({
            statement: {text: 'SELECT 1'},
            nextOffset: sql.indexOf('SELECT 2'),
        });
    });

    it('preserves the existing statement boundary for inter-statement whitespace', () => {
        expect(getStatementNavigation('SELECT 1;\n\nSELECT 2;', 10)?.nextOffset).toBe(11);
    });

    it('ignores semicolons and comment markers inside strings and quoted identifiers', () => {
        const first = `SELECT '; -- /*' AS "a; -- /*", $$; -- /*$$`;
        const script = `${first}; /* outer /* nested */ comment */ SELECT 2;`;
        expect(getStatementNavigation(script, first.indexOf('--'), 'postgres')).toMatchObject({
            statement: {text: first},
            nextOffset: script.indexOf('SELECT 2'),
        });
    });

    it('advances by SQL Server batch instead of breaking variable scope on semicolons', () => {
        const first = 'DECLARE @x INT = 1;\nSELECT @x;';
        const script = `${first}\nGO\n-- next batch\nSELECT 2;`;
        expect(getStatementNavigation(script, first.indexOf('SELECT'), 'mssql')).toMatchObject({
            statement: {text: first},
            nextOffset: script.indexOf('SELECT 2'),
        });
    });

    it('returns the final statement without advancing into trailing comments', () => {
        const target = getStatementNavigation(sql, sql.indexOf('SELECT 2'), 'postgres');
        expect(target?.statement.text).toContain('SELECT 2');
        expect(target?.nextOffset).toBeUndefined();
    });

    it.each(['', '\r\n \t;', '-- only\n/* trivia; */;'])(
        'has no runnable statement in %j',
        (text) => {
            expect(getStatementNavigation(text, 0)).toBeUndefined();
        },
    );
});
