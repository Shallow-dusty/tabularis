import {tabularisDark} from '@/themes/presets/tabularisDark';
import {tabularisLight} from '@/themes/presets/tabularisLight';
import type {QueryResult} from '@/types/editor';
import type {CellChartConfig, ChartType} from '@/types/notebook';
import type {ThemeColors} from '@/types/theme';
import {buildCategoricalSeries} from './chartPalette';
import {formatCellValue} from './dataGrid';
import {escapeHtml} from './escape';
import {canRenderChart} from './notebookChart';
import {
    chartSeriesKey,
    formatChartTick,
    getSeriesDash,
    MAX_BAR_SIZE,
    shapeResultChartData,
    truncateChartLabel,
} from './resultChart';

const darkSeries = buildCategoricalSeries(tabularisDark.colors);
const lightSeries = buildCategoricalSeries(tabularisLight.colors);
const seriesSlots = Math.min(darkSeries.length, lightSeries.length);

function themeVariables(colors: ThemeColors, series: string[]): string {
    return `--chart-surface:${colors.bg.base}; --chart-text:${colors.text.primary};
      --chart-tick:${colors.text.muted}; --chart-grid:${colors.border.default};
      ${series
          .slice(0, seriesSlots)
          .map((color, i) => `--chart-series-${i}:${color};`)
          .join(' ')}`;
}

export const NOTEBOOK_CHART_CSS = `
  .notebook-chart { ${themeVariables(tabularisDark.colors, darkSeries)}
    margin: 0; padding: .75rem; background: var(--chart-surface); color: var(--chart-text); }
  @media (prefers-color-scheme: light), print {
    .notebook-chart { ${themeVariables(tabularisLight.colors, lightSeries)} }
  }
  .notebook-chart figcaption { font-weight: 600; margin-bottom: .5rem; overflow-wrap: anywhere; }
  .notebook-chart-plot { display: block; width: 100%; height: auto; margin: 0 auto; }
  .notebook-chart text { fill: var(--chart-tick); font-size: 14px; }
  .notebook-chart-grid { stroke: var(--chart-grid); }
  .notebook-chart-axis { stroke: var(--chart-tick); }
  .notebook-chart-line { fill: none; stroke: var(--chart-series); stroke-width: 2; }
  .notebook-chart-mark { fill: var(--chart-series); }
  .notebook-chart-slice { stroke: var(--chart-surface); stroke-width: 1; }
  .notebook-chart-legend { display: flex; flex-wrap: wrap; gap: .25rem 1rem;
    justify-content: center; margin: .5rem 0 0; padding: 0; list-style: none;
    font-size: .85rem; overflow-wrap: anywhere; }
  .notebook-chart-legend li { display: flex; align-items: baseline; gap: .35rem; min-width: 0; margin: 0; }
  .notebook-chart-legend svg { flex: none; width: 1.25em; height: .7em; }
`;

interface Series {
    name: string;
    values: (number | null)[];
}

const WIDTH = 640;
const LEFT = 80;
const RIGHT = WIDTH - 72;
const TOP = 12;
const BOTTOM = 204;
const LINE_MARKER_LIMIT = 40;
const PERCENT_FORMAT = new Intl.NumberFormat('en', {style: 'percent', maximumFractionDigits: 1});

function seriesStyle(index: number): string {
    return `style="--chart-series:var(--chart-series-${index % seriesSlots})"`;
}

function lineDash(index: number): string {
    const dash = getSeriesDash(index);
    return dash ? ` stroke-dasharray="${dash}"` : '';
}

function tickText(x: number, y: number, text: string, anchor = 'middle'): string {
    return `<text x="${x}" y="${y}" text-anchor="${anchor}">${escapeHtml(text)}</text>`;
}

function tickValue(value: number): string {
    const magnitude = Math.abs(value);
    return magnitude > 0 && (magnitude < 0.1 || magnitude >= 1e15)
        ? value.toExponential(1)
        : formatChartTick(value, 'en');
}

function renderCartesian(
    type: 'bar' | 'line',
    labels: string[],
    labelColumn: string,
    series: Series[],
): string {
    let min = 0;
    let max = 0;
    for (const {values} of series) {
        for (const value of values) {
            if (value === null) continue;
            min = Math.min(min, value);
            max = Math.max(max, value);
        }
    }
    // Scale before subtracting so a range spanning opposite finite extremes cannot overflow.
    const scale = Math.max(-min, max) || 1;
    const low = min / scale;
    const high = (min === max ? 1 : max) / scale;
    const y = (normalized: number) => TOP + ((high - normalized) / (high - low)) * (BOTTOM - TOP);
    const baseline = y(0);
    const band = (RIGHT - LEFT) / labels.length;
    const x = (index: number) => LEFT + (index + 0.5) * band;
    const barSlot = Math.min(MAX_BAR_SIZE + 2, (band * 0.8) / series.length);

    let axes = '';
    for (let i = 0; i <= 4; i++) {
        const tick = low * (1 - i / 4) + high * (i / 4);
        const yy = y(tick);
        axes += `<line class="notebook-chart-grid" x1="${LEFT}" x2="${RIGHT}" y1="${yy}" y2="${yy}"/>`;
        axes += tickText(LEFT - 8, yy + 5, tickValue(tick * scale), 'end');
    }
    axes += `<path class="notebook-chart-axis" fill="none" d="M${LEFT},${TOP} V${BOTTOM} H${RIGHT} M${LEFT},${baseline} H${RIGHT}"/>`;
    const tickCount = Math.min(4, labels.length);
    for (let tick = 0; tick < tickCount; tick++) {
        const index =
            tickCount === 1 ? 0 : Math.round((tick * (labels.length - 1)) / (tickCount - 1));
        axes += tickText(x(index), BOTTOM + 20, truncateChartLabel(labels[index], 10));
    }
    axes += tickText((LEFT + RIGHT) / 2, BOTTOM + 42, truncateChartLabel(labelColumn, 40));

    const marks = series.map(({name, values}, s) => {
        let path = '';
        let dotsOrBars = '';
        values.forEach((value, i) => {
            if (value === null) return;
            const xx = x(i);
            const yy = y(value / scale);
            const tooltip = `<title>${escapeHtml(`${labels[i]} · ${name}: ${value}`)}</title>`;
            if (type === 'bar') {
                const width = barSlot * 0.85;
                const left = xx + (s - (series.length - 1) / 2) * barSlot - width / 2;
                const height = Math.abs(yy - baseline);
                // Give an actual zero a visible mark; missing values have none.
                const top = value === 0 ? Math.max(TOP, baseline - 1) : Math.min(yy, baseline);
                dotsOrBars += `<rect class="notebook-chart-mark" x="${left}" y="${top}" width="${width}" height="${value === 0 ? 1 : height}">${tooltip}</rect>`;
            } else {
                const adjacent = i > 0 && values[i - 1] !== null;
                path += `${adjacent ? 'L' : 'M'}${xx},${yy} `;
                if (labels.length <= LINE_MARKER_LIMIT || (!adjacent && values[i + 1] == null)) {
                    dotsOrBars += `<circle class="notebook-chart-mark" cx="${xx}" cy="${yy}" r="3">${tooltip}</circle>`;
                }
            }
        });
        const line = path
            ? `<path class="notebook-chart-line" d="${path.trimEnd()}"${lineDash(s)}/>`
            : '';
        return `<g ${seriesStyle(s)}>${line}${dotsOrBars}</g>`;
    });
    return axes + marks.join('');
}

interface LegendItem {
    text: string;
    color: number;
}

function renderLegend(items: LegendItem[], type: ChartType): string {
    return `<ul class="notebook-chart-legend" role="list">${items
        .map(({text, color}) => {
            const key =
                type === 'line'
                    ? `<path class="notebook-chart-line" d="M0,4 H20"${lineDash(color)}/>`
                    : '<rect class="notebook-chart-mark" width="20" height="8"/>';
            return `<li><svg aria-hidden="true" viewBox="0 0 20 8" ${seriesStyle(color)}>${key}</svg><span>${escapeHtml(text)}</span></li>`;
        })
        .join('')}</ul>`;
}

function renderPie(
    labels: string[],
    {name, values}: Series,
): {marks: string; legend: LegendItem[]} | null {
    let max = 0;
    for (const value of values) {
        // A pie cannot represent negative shares. Keep the original values in the table.
        if (value !== null && value < 0) return null;
        max = Math.max(max, value ?? 0);
    }
    if (max === 0) return null;

    const weights = values.map((value) => (value ?? 0) / max);
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const cx = WIDTH / 2;
    const cy = 114;
    const radius = 104;
    const point = (fraction: number) => {
        const angle = fraction * 2 * Math.PI - Math.PI / 2;
        return `${cx + radius * Math.cos(angle)},${cy + radius * Math.sin(angle)}`;
    };
    const legend: LegendItem[] = [];
    let marks = '';
    let accumulated = 0;
    weights.forEach((weight, i) => {
        if (weight === 0) return;
        const start = accumulated / total;
        accumulated += weight;
        const end = accumulated / total;
        const share = end - start;
        const text = `${labels[i]} · ${PERCENT_FORMAT.format(weight / total)}`;
        const tooltip = `<title>${escapeHtml(`${text} · ${name}: ${values[i]}`)}</title>`;
        const attrs = `class="notebook-chart-mark notebook-chart-slice" ${seriesStyle(i)}`;
        // One full turn has coincident endpoints; SVG needs a circle instead of an arc.
        if (share === 1) {
            marks += `<circle ${attrs} cx="${cx}" cy="${cy}" r="${radius}">${tooltip}</circle>`;
        } else if (share > 0) {
            marks += `<path ${attrs} d="M${cx},${cy} L${point(start)} A${radius},${radius} 0 ${share > 0.5 ? 1 : 0} 1 ${point(end)} Z">${tooltip}</path>`;
        }
        legend.push({text, color: i});
    });
    return {marks, legend};
}

/** Renders the selected Notebook series as script-free SVG, or nothing for unchartable results. */
export function renderNotebookChartSvg(
    result: QueryResult,
    config: CellChartConfig,
    title?: string,
): string {
    const {type, labelColumn, valueColumns} = config;
    if (!canRenderChart(result) || (type !== 'bar' && type !== 'line' && type !== 'pie')) return '';
    const labelIndex = result.columns.indexOf(labelColumn);
    if (labelIndex === -1) return '';

    // Like CellChart, pie uses only the first selected value column. Use indexed keys so
    // arbitrary SQL column names never overlap category labels or object properties.
    const valueIndices = [...new Set(type === 'pie' ? valueColumns.slice(0, 1) : valueColumns)]
        .map((column) => result.columns.indexOf(column))
        .filter((index) => index !== -1);
    if (valueIndices.length === 0) return '';

    // Format JSON categories as in the result table instead of coercing objects to strings.
    const isObjectLabel = (row: unknown[]) =>
        row[labelIndex] !== null && typeof row[labelIndex] === 'object';
    const chartResult = result.rows.some(isObjectLabel)
        ? {
              ...result,
              rows: result.rows.map((row) => {
                  if (!isObjectLabel(row)) return row;
                  const normalized = [...row];
                  normalized[labelIndex] = formatCellValue(row[labelIndex]);
                  return normalized;
              }),
          }
        : result;
    const data = shapeResultChartData(
        chartResult,
        {type: type === 'pie' ? 'bar' : type, labelIndex, valueIndices, columns: result.columns},
        result.rows.length, // Notebook charts plot all loaded rows in result order.
    );
    const labels = data.map(({label}) => label);
    const series = valueIndices.flatMap((index): Series[] => {
        const key = chartSeriesKey(index);
        const values = data.map((point) => {
            const value = point[key];
            return typeof value === 'number' && Number.isFinite(value) ? value : null;
        });
        return values.some((value) => value !== null)
            ? [{name: result.columns[index], values}]
            : [];
    });
    if (series.length === 0) return '';

    const names = series.map(({name}) => name).join(', ');
    const description = `${type.toUpperCase()} · ${names} / ${labelColumn}`;
    const caption = title?.trim() || description;
    const accessibleTitle = escapeHtml(
        caption === description ? description : `${caption} · ${description}`,
    );
    const svgHeight = type === 'pie' ? 228 : 256;
    const plot =
        type === 'pie'
            ? renderPie(labels, series[0])
            : {
                  marks: renderCartesian(type, labels, labelColumn, series),
                  legend: series.map(({name}, color) => ({text: name, color})),
              };
    if (!plot) return '';

    return `<figure class="notebook-chart"><figcaption>${escapeHtml(caption)}</figcaption><svg xmlns="http://www.w3.org/2000/svg" class="notebook-chart-plot" viewBox="0 0 ${WIDTH} ${svgHeight}" role="img" aria-label="${accessibleTitle}"><title>${accessibleTitle}</title>${plot.marks}</svg>${renderLegend(plot.legend, type)}</figure>`;
}
