import {describe, it, expect} from 'vitest';
import {exportNotebookToHtml} from '@/utils/notebookHtmlExport';
import type {NotebookCell} from '@/types/notebook';

function makeCell(overrides: Partial<NotebookCell> = {}): NotebookCell {
    return {
        id: 'c1',
        type: 'sql',
        content: '',
        result: null,
        error: undefined,
        executionTime: null,
        isLoading: false,
        ...overrides,
    };
}

describe('notebookHtmlExport', () => {
    it('should produce valid HTML document', () => {
        const html = exportNotebookToHtml('Test', []);
        expect(html).toContain('<!DOCTYPE html>');
        expect(html).toContain('<title>Test</title>');
        expect(html).toContain('</html>');
    });

    it('should render markdown cells', () => {
        const cells = [makeCell({type: 'markdown', content: '# Hello World'})];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('<h1>Hello World</h1>');
        expect(html).toContain('class="markdown-cell"');
    });

    it('should render SQL cells with code', () => {
        const cells = [makeCell({type: 'sql', content: 'SELECT * FROM users'})];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('SELECT * FROM users');
        expect(html).toContain('class="sql-code"');
    });

    it('should render SQL cell results as table', () => {
        const cells = [
            makeCell({
                type: 'sql',
                content: 'SELECT 1',
                result: {
                    columns: ['id', 'name'],
                    rows: [
                        [1, 'Alice'],
                        [2, 'Bob'],
                    ],
                    affected_rows: 0,
                },
                executionTime: 42,
            }),
        ];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('<th>id</th>');
        expect(html).toContain('<th>name</th>');
        expect(html).toContain('<td>Alice</td>');
        expect(html).toContain('2 rows');
        expect(html).toContain('42ms');
    });

    it('places a visible SQL chart between its query and the unchanged result table', () => {
        const cell = makeCell({
            name: 'Totals <by month>',
            content: 'SELECT month, total FROM sales',
            result: {
                columns: ['month', 'total'],
                rows: [
                    ['Jan', 3],
                    ['Feb', 0],
                ],
                affected_rows: 0,
            },
            chartConfig: {type: 'bar', labelColumn: 'month', valueColumns: ['total']},
        });
        const html = exportNotebookToHtml('Results', [
            makeCell({type: 'markdown', content: '# Sales'}),
            cell,
        ]);
        const doc = new DOMParser().parseFromString(html, 'text/html');
        expect(
            Array.from(doc.querySelector('.sql-cell')!.children, ({tagName}) => tagName),
        ).toEqual(['DIV', 'PRE', 'DIV', 'FIGURE', 'TABLE']);
        expect(doc.querySelector('.markdown-cell h1')?.textContent).toBe('Sales');
        expect(doc.querySelector('.sql-code')?.textContent).toBe(cell.content);
        expect(doc.querySelector('figcaption')?.textContent).toBe(cell.name);
        expect(doc.querySelectorAll('svg[role="img"]')).toHaveLength(1);
        expect(
            Array.from(doc.querySelectorAll('tbody td'), ({textContent}) => textContent),
        ).toEqual(['Jan', '3', 'Feb', '0']);
        expect(doc.querySelector('script, link[rel="stylesheet"], svg use, svg image')).toBeNull();
        expect(doc.querySelector('style')?.textContent).toContain('prefers-color-scheme: light');
    });

    it('keeps exporting SQL and results when charts are hidden, loading, errored or unchartable', () => {
        const cell = makeCell({
            content: 'SELECT category, total FROM sales',
            result: {columns: ['category', 'total'], rows: [['A', 5]], affected_rows: 0},
            chartConfig: {type: 'line', labelColumn: 'category', valueColumns: ['total']},
        });
        const html = exportNotebookToHtml('Results', [
            {...cell, isChartVisible: false},
            {...cell, isLoading: true},
            {...cell, error: 'query failed'},
            {...cell, chartConfig: {type: 'line', labelColumn: 'missing', valueColumns: ['total']}},
            {...cell, chartConfig: null, isChartVisible: true},
            {...cell, isChartVisible: true},
        ]);
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const cells = doc.querySelectorAll('.sql-cell');
        expect(Array.from(cells, (node) => !!node.querySelector('svg[role="img"]'))).toEqual([
            false,
            false,
            false,
            false,
            false,
            true,
        ]);
        expect(doc.querySelectorAll('.sql-code')).toHaveLength(6);
        expect(doc.querySelectorAll('.result-table')).toHaveLength(6);
        expect(doc.querySelector('.cell-error')?.textContent).toBe('query failed');
    });

    it('should render SQL cell errors', () => {
        const cells = [
            makeCell({
                type: 'sql',
                content: 'BAD SQL',
                error: 'syntax error near BAD',
            }),
        ];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('syntax error near BAD');
        expect(html).toContain('class="cell-error"');
    });

    it('should escape HTML in content', () => {
        const cells = [makeCell({type: 'markdown', content: 'Use <script>alert(1)</script>'})];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).not.toContain('<script>');
        expect(html).toContain('&lt;script&gt;');
    });

    it('should handle null values in result table', () => {
        const cells = [
            makeCell({
                type: 'sql',
                content: 'SELECT 1',
                result: {
                    columns: ['val'],
                    rows: [[null]],
                    affected_rows: 0,
                },
            }),
        ];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('<em>NULL</em>');
    });

    it('should write JSON values as JSON instead of [object Object]', () => {
        const cells = [
            makeCell({
                type: 'sql',
                content: 'SELECT data, tags FROM t',
                result: {
                    columns: ['data', 'tags', 'missing'],
                    rows: [[{a: 1, b: '<x>'}, ['red', 'blue'], undefined]],
                    affected_rows: 0,
                },
            }),
        ];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).not.toContain('[object Object]');
        expect(html).toContain('<td>{&quot;a&quot;:1,&quot;b&quot;:&quot;&lt;x&gt;&quot;}</td>');
        expect(html).toContain('<td>[&quot;red&quot;,&quot;blue&quot;]</td>');
        expect(html).toContain('<td><em>NULL</em></td>');
    });

    it('should render cell schema/database in SQL cell header', () => {
        const cells = [
            makeCell({
                type: 'sql',
                content: 'SELECT 1',
                schema: 'production_db',
            }),
        ];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('production_db');
        expect(html).toContain('SQL Cell #1');
    });

    it('should not render schema when not set', () => {
        const cells = [makeCell({type: 'sql', content: 'SELECT 1'})];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).not.toContain('· <span');
    });

    it('should render bold and italic in markdown', () => {
        const cells = [
            makeCell({
                type: 'markdown',
                content: '**bold** and *italic*',
            }),
        ];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('<strong>bold</strong>');
        expect(html).toContain('<em>italic</em>');
    });
});
