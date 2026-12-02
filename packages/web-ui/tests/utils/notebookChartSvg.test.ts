import {describe, expect, it} from 'vitest';
import type {QueryResult} from '@/types/editor';
import type {CellChartConfig} from '@/types/notebook';
import {renderNotebookChartSvg} from '@/utils/notebookChartSvg';

function result(rows: QueryResult['rows'], columns = ['month', 'revenue', 'cost']): QueryResult {
    return {columns, rows, affected_rows: 0};
}

function config(overrides: Partial<CellChartConfig> = {}): CellChartConfig {
    return {type: 'bar', labelColumn: 'month', valueColumns: ['revenue'], ...overrides};
}

function parse(markup: string): Document {
    expect(markup).not.toMatch(/\b(?:NaN|Infinity|undefined)\b/);
    return new DOMParser().parseFromString(markup, 'text/html');
}

describe('renderNotebookChartSvg', () => {
    it('draws grouped bars for the selected series in order, with a shared zero baseline', () => {
        const doc = parse(
            renderNotebookChartSvg(
                result([
                    ['Jan', -4, '2.5'],
                    ['Feb', 0, null],
                ]),
                config({valueColumns: ['cost', 'revenue']}),
                'Monthly results',
            ),
        );
        const svg = doc.querySelector('svg[role="img"]');
        expect(svg?.namespaceURI).toBe('http://www.w3.org/2000/svg');
        expect(svg?.getAttribute('aria-label')).toBe(
            'Monthly results · BAR · cost, revenue / month',
        );
        expect(svg?.querySelector('title')?.textContent).toBe(svg?.getAttribute('aria-label'));
        expect(svg?.hasAttribute('viewBox')).toBe(true);
        const bars = Array.from(doc.querySelectorAll('svg[role="img"] rect'));
        expect(bars.map((bar) => bar.textContent)).toEqual([
            'Jan · cost: 2.5',
            'Jan · revenue: -4',
            'Feb · revenue: 0',
        ]);
        expect(Number(bars[0].getAttribute('x'))).toBeLessThan(Number(bars[1].getAttribute('x')));
        const baseline = Number(bars[1].getAttribute('y'));
        expect(
            Number(bars[0].getAttribute('y')) + Number(bars[0].getAttribute('height')),
        ).toBeCloseTo(baseline);
        expect(Number(bars[2].getAttribute('height'))).toBe(1);
        expect(Array.from(doc.querySelectorAll('li')).map((item) => item.textContent)).toEqual([
            'cost',
            'revenue',
        ]);
    });

    it('draws line series across consecutive points, with a gap and a marker for an isolated point', () => {
        const doc = parse(
            renderNotebookChartSvg(
                result([
                    ['A', 1, 3],
                    ['B', null, 2],
                    ['C', -5, 1],
                    ['D', 0, 0],
                ]),
                config({type: 'line', valueColumns: ['revenue', 'cost']}),
            ),
        );
        const lines = doc.querySelectorAll('svg[role="img"] path.notebook-chart-line');
        expect(lines).toHaveLength(2);
        expect(lines[0].getAttribute('d')).toMatch(/^M[^ML]+ M[^ML]+ L[^ML]+$/);
        expect(lines[1].getAttribute('stroke-dasharray')).toBeTruthy();
        const dots = Array.from(doc.querySelectorAll('svg[role="img"] circle'));
        expect(dots.map((dot) => dot.textContent)).toContain('A · revenue: 1');
        expect(dots.map((dot) => dot.textContent)).not.toContain('B · revenue: 0');
    });

    it('draws pie slices from the first selected series only, preserving category order', () => {
        const doc = parse(
            renderNotebookChartSvg(
                result([
                    ['March', 3, 1],
                    ['Jan', '1.00', 3],
                    ['Feb', 0, 50],
                    ['April', null, 100],
                ]),
                config({type: 'pie', valueColumns: ['revenue', 'cost']}),
            ),
        );
        expect(doc.querySelectorAll('svg[role="img"] path')).toHaveLength(2);
        expect(Array.from(doc.querySelectorAll('li')).map((item) => item.textContent)).toEqual([
            'March · 75%',
            'Jan · 25%',
        ]);
    });

    it('draws a full circle for one non-zero pie slice', () => {
        const doc = parse(
            renderNotebookChartSvg(
                result([
                    ['A', 5],
                    ['B', 0],
                ]),
                config({type: 'pie'}),
            ),
        );
        expect(doc.querySelector('svg[role="img"] circle title')?.textContent).toBe(
            'A · 100% · revenue: 5',
        );
    });

    it.each(['bar', 'line'] as const)('keeps an all-zero single-point %s visible', (type) => {
        const doc = parse(renderNotebookChartSvg(result([['A', 0]]), config({type})));
        expect(doc.querySelector('svg[role="img"] .notebook-chart-mark title')?.textContent).toBe(
            'A · revenue: 0',
        );
    });

    it.each(['bar', 'line', 'pie'] as const)(
        'avoids infinite plot coordinates for extreme finite %s values',
        (type) => {
            const doc = parse(
                renderNotebookChartSvg(
                    result([
                        ['A', Number.MAX_VALUE],
                        ['B', type === 'pie' ? Number.MAX_VALUE : -Number.MAX_VALUE],
                    ]),
                    config({type}),
                ),
            );
            expect(doc.querySelectorAll('svg[role="img"] .notebook-chart-mark')).toHaveLength(2);
        },
    );

    it('leaves out charts with no usable rows or columns', () => {
        expect(renderNotebookChartSvg(result([]), config())).toBe('');
        expect(renderNotebookChartSvg(result([['A', 1]]), config({labelColumn: 'missing'}))).toBe(
            '',
        );
        expect(
            renderNotebookChartSvg(result([['A', 1]]), config({valueColumns: ['missing']})),
        ).toBe('');
        expect(renderNotebookChartSvg(result([['A', 1]]), config({valueColumns: []}))).toBe('');
        expect(
            renderNotebookChartSvg(
                result([
                    ['A', null],
                    ['B', 'n/a'],
                    ['C', Infinity],
                    ['D', '1e500'],
                ]),
                config(),
            ),
        ).toBe('');
    });

    it('omits a pie with no positive total, negative shares, or an invalid first series', () => {
        const pie = config({type: 'pie', valueColumns: ['revenue', 'cost']});
        expect(renderNotebookChartSvg(result([['A', 0, 1]]), pie)).toBe('');
        expect(
            renderNotebookChartSvg(
                result([
                    ['A', 4, 1],
                    ['B', -1, 2],
                ]),
                pie,
            ),
        ).toBe('');
        expect(
            renderNotebookChartSvg(result([['A', 1, 2]]), {
                ...pie,
                valueColumns: ['missing', 'cost'],
            }),
        ).toBe('');
    });

    it('keeps valid series when another selected column is missing or no longer numeric', () => {
        const doc = parse(
            renderNotebookChartSvg(
                result([['A', 'unknown', 7]]),
                config({valueColumns: ['missing', 'revenue', 'cost']}),
            ),
        );
        expect(doc.querySelector('svg[role="img"] rect title')?.textContent).toBe('A · cost: 7');
        expect(Array.from(doc.querySelectorAll('li')).map((item) => item.textContent)).toEqual([
            'cost',
        ]);
    });

    it('preserves category text when SQL series are named like chart or object keys', () => {
        const doc = parse(
            renderNotebookChartSvg(
                result([['Jan', 4, 6, 8]], ['month', 'label', 'c0', '__proto__']),
                config({valueColumns: ['label', 'c0', '__proto__']}),
            ),
        );
        const bars = Array.from(doc.querySelectorAll('svg[role="img"] rect title'));
        expect(bars.map((bar) => bar.textContent)).toEqual([
            'Jan · label: 4',
            'Jan · c0: 6',
            'Jan · __proto__: 8',
        ]);
    });

    it('formats JSON category labels just like the result table', () => {
        const doc = parse(
            renderNotebookChartSvg(
                result([
                    ['A', 3],
                    [{toString: 'B'}, 5],
                ]),
                config(),
            ),
        );
        expect(
            Array.from(
                doc.querySelectorAll('svg[role="img"] rect title'),
                ({textContent}) => textContent,
            ),
        ).toEqual(['A · revenue: 3', '{"toString":"B"} · revenue: 5']);
    });

    it('renders titles, categories, and legend names as text with short axis ticks', () => {
        const text = '<script>&"\'🚀 longer category';
        const name = '<strong>&"\' revenue';
        const markup = renderNotebookChartSvg(
            result([[text, 5]], ['<Month>', name]),
            config({labelColumn: '<Month>', valueColumns: [name]}),
            text,
        );
        const doc = parse(markup);
        expect(doc.querySelector('script, strong')).toBeNull();
        expect(doc.querySelector('figcaption')?.textContent).toBe(text);
        expect(doc.querySelector('svg[role="img"]')?.getAttribute('aria-label')).toContain(text);
        expect(doc.querySelector('svg[role="img"] rect title')?.textContent).toBe(
            `${text} · ${name}: 5`,
        );
        expect(doc.querySelector('li')?.textContent).toBe(name);
        expect(Array.from(doc.querySelectorAll('text')).map((tick) => tick.textContent)).toContain(
            `${text.slice(0, 9)}…`,
        );
        expect(markup).toContain('&lt;script&gt;&amp;&quot;&#39;');
    });
});
