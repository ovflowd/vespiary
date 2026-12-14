import { useEffect, useRef } from 'preact/hooks';
import uPlot from 'uplot';

import { html } from '../lib/html.mjs';

/** @import { Markup, Series } from '../types.d.ts' */

/** Narrowest a chart is drawn, in pixels. */
const MIN_WIDTH = 120;

/** Number of `--chart-N` colours the stylesheet defines. */
const PALETTE_SIZE = 5;

/**
 * @typedef {object} ChartShape
 * @property {Series[]} series - The lines
 * @property {number} height - Height in pixels
 * @property {boolean} spark - A sparkline: no axes, no cursor, thinner lines
 * @property {((value: number) => string) | undefined} format - Formats y-axis
 * ticks
 * @property {number | undefined} min - Fixed lower end of the y axis
 * @property {number | undefined} max - Fixed upper end of the y axis
 */

/**
 * The value of a CSS custom property of the document.
 *
 * @param {string} name - e.g. `--muted`
 * @returns {string} Its computed value
 */
const cssVar = name =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/**
 * The two axes of a full chart, in the theme's colours.
 *
 * @param {((value: number) => string) | undefined} format - Formats y-axis
 * ticks
 * @returns {uPlot.Axis[]} The x and y axes
 */
const axes = format => {
  const stroke = cssVar('--muted');
  const gridColor = cssVar('--border');
  const style = {
    stroke,
    grid: { stroke: gridColor, width: 1 },
    ticks: { stroke: gridColor },
  };
  const values = format
    ? (/** @type {uPlot} */ _chart, /** @type {number[]} */ ticks) =>
        ticks.map(format)
    : undefined;

  return [style, { ...style, values, size: 60 }];
};

/**
 * The uPlot options of a chart.
 *
 * @param {ChartShape} shape - What to draw
 * @param {number} width - Width in pixels
 * @returns {uPlot.Options} Options for `new uPlot`
 */
const chartOptions = ({ series, height, spark, format, min, max }, width) => {
  const colors = Array.from({ length: PALETTE_SIZE }, (_, index) =>
    cssVar(`--chart-${index + 1}`)
  );
  const fixedRange = min !== undefined || max !== undefined;

  return {
    width,
    height,
    legend: { show: false },
    cursor: spark ? { show: false } : { y: false, points: { size: 6 } },
    scales: {
      x: { time: true },
      y: fixedRange ? { range: [min ?? 0, max ?? 100] } : {},
    },
    axes: spark ? [{ show: false }, { show: false }] : axes(format),
    series: [
      {},
      ...series.map((item, index) => ({
        label: item.label,
        stroke: colors[index % colors.length],
        width: spark ? 1.5 : 2,
        points: { show: false },
        spanGaps: true,
      })),
    ],
  };
};

/**
 * The data of a chart as uPlot wants it: x in seconds, then each series.
 *
 * @param {number[]} x - Times in ms since the epoch
 * @param {Series[]} series - The lines
 * @returns {uPlot.AlignedData} Aligned columns
 */
const chartData = (x, series) => [
  x.map(at => at / 1000),
  ...series.map(item => item.values),
];

/**
 * Colour keys of a chart with several lines.
 *
 * @param {{ series: Series[] }} props - The lines
 * @returns {Markup} The legend
 */
const Legend = ({ series }) =>
  html`<figcaption class="legend">
    ${series.map(
      (item, index) =>
        html`<span
          ><i
            class=${`swatch s${(index % PALETTE_SIZE) + 1}`}
            aria-hidden="true"
          ></i
          >${item.label}</span
        >`
    )}
  </figcaption>`;

/**
 * Time-series line chart on uPlot. Purely visual: `summary` is its accessible
 * name, and pages show the numbers as text or tables next to it.
 *
 * @param
 * {{ x: number[], series: Series[], summary: string, height?: number, spark?: boolean, format?: (value: number) => string, min?: number, max?: number }}
 * props - Times in ms since the epoch, the lines, an accessible summary, and
 * the drawing options
 * @returns {Markup} The chart figure
 */
export const LineChart = ({
  x,
  series,
  summary,
  height = 180,
  spark = false,
  format,
  min,
  max,
}) => {
  const host = useRef(/** @type {HTMLDivElement | null} */ (null));
  const chart = useRef(/** @type {uPlot | null} */ (null));

  useEffect(() => {
    const element = host.current;
    if (!element) {
      return undefined;
    }

    /**
     * The width to draw at: the host's, but never narrower than the minimum.
     */
    const width = () => Math.max(element.clientWidth, MIN_WIDTH);
    const instance = new uPlot(
      chartOptions({ series, height, spark, format, min, max }, width()),
      chartData(x, series),
      element
    );
    chart.current = instance;
    const observer = new ResizeObserver(() => {
      instance.setSize({ width: width(), height });
    });
    observer.observe(element);

    return () => {
      observer.disconnect();
      instance.destroy();
      chart.current = null;
    };
  }, [`${series.length}:${spark}:${height}:${min}:${max}`]);

  useEffect(() => {
    chart.current?.setData(chartData(x, series));
  }, [x, series]);

  return html`<figure class="chart-figure">
    <div
      ref=${host}
      class=${spark ? 'chart spark' : 'chart'}
      role="img"
      aria-label=${summary}
    ></div>
    ${spark || series.length < 2 ? null : html`<${Legend} series=${series} />`}
  </figure>`;
};
