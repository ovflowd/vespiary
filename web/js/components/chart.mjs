import { useEffect, useRef } from 'preact/hooks';
import uPlot from 'uplot';

import { html } from '../lib/html.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { Markup, Series } from '../types.d.ts' */

/** Narrowest a chart is drawn, in pixels. */
const MIN_WIDTH = 120;

/** Number of `--chart-N` colours the stylesheet defines. */
const PALETTE_SIZE = 5;

/**
 * @typedef {object} ChartShape
 * @property {Series[]} series - The lines
 * @property {number} height - Height in pixels
 * @property {boolean} compact - Use one line of time labels inside a short chart
 * @property {boolean} spark - A sparkline: no axes, no cursor, thinner lines
 * @property {((value: number) => string) | undefined} format - Formats y-axis
 * ticks
 * @property {number | undefined} min - Fixed lower end of the y axis
 * @property {number | undefined} max - Fixed upper end of the y axis
 * @property {number | undefined} windowMs - Width of the x axis in ms, ending
 * at the last sample
 */

/**
 * A colour token of the stylesheet as the canvas can draw it. The tokens are
 * `light-dark()` pairs, which only an element's `color` resolves, so a
 * hidden probe reads it in the theme in use.
 *
 * @param {string} name - e.g. `--muted`
 * @returns {string} The colour, e.g. `rgb(89, 84, 72)`
 */
export const cssColor = name => {
  const probe = document.createElement('span');
  probe.hidden = true;
  probe.style.color = `var(${name})`;
  document.documentElement.append(probe);
  const { color } = getComputedStyle(probe);
  probe.remove();

  return color;
};

/**
 * Show seconds for close ticks and the date for runs spanning days.
 *
 * @param {uPlot} chart - The chart
 * @param {number[]} ticks - Times in seconds
 * @returns {string[]} Local time labels
 */
const timeLabels = (chart, ticks) => {
  const scale = chart.scales.x;
  const span = Number(scale?.max) - Number(scale?.min);
  let pattern = span < 600 ? '{HH}:{mm}:{ss}' : '{HH}:{mm}';
  if (span >= 86400) {
    pattern = '{MM}/{DD} {HH}:{mm}';
  }
  const format = uPlot.fmtDate(pattern);
  return ticks.map(tick => format(new Date(tick * 1000)));
};

/**
 * The two axes of a full chart, in the theme's colours.
 *
 * @param {((value: number) => string) | undefined} format - Formats y-axis
 * ticks
 * @param {boolean} compact - Fit a short chart
 * @returns {uPlot.Axis[]} The x and y axes
 */
const axes = (format, compact) => {
  const stroke = cssColor('--muted');
  const gridColor = cssColor('--border');
  const style = {
    stroke,
    grid: { stroke: gridColor, width: 1 },
    ticks: { stroke: gridColor },
  };
  const values = format
    ? (/** @type {uPlot} */ _chart, /** @type {number[]} */ ticks) =>
        ticks.map(format)
    : undefined;

  if (compact) {
    return [
      { ...style, space: 68, size: 28, values: timeLabels },
      { ...style, values, size: 74 },
    ];
  }
  return [style, { ...style, values, size: 60 }];
};

/**
 * An x range of a fixed span ending at the last sample, so a node that reported
 * for ten minutes does not stretch those minutes across the whole chart.
 *
 * @param {number} windowMs - Width of the range in ms
 * @returns {uPlot.Range.Function} The range function of the x scale
 */
const trailingWindow = windowMs => (_chart, _min, last) => [
  last - windowMs / 1000,
  last,
];

/**
 * The uPlot options of a chart.
 *
 * @param {ChartShape} shape - What to draw
 * @param {number} width - Width in pixels
 * @returns {uPlot.Options} Options for `new uPlot`
 */
const chartOptions = (
  { series, height, compact, spark, format, min, max, windowMs },
  width
) => {
  const colors = Array.from({ length: PALETTE_SIZE }, (_, index) =>
    cssColor(`--chart-${index + 1}`)
  );
  const fixedRange = min !== undefined || max !== undefined;

  return {
    width,
    height,
    ...(compact && { padding: /** @type {uPlot.Padding} */ ([10, 40, 0, 0]) }),
    legend: { show: false },
    cursor: spark ? { show: false } : { y: false, points: { size: 6 } },
    scales: {
      x: windowMs
        ? { time: true, range: trailingWindow(windowMs) }
        : { time: true },
      y: fixedRange ? { range: [min ?? 0, max ?? 100] } : {},
    },
    axes: spark ? [{ show: false }, { show: false }] : axes(format, compact),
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
 * Colour keys of a chart with several lines. A figure has one caption, so the
 * legend is a plain block when the chart already has one.
 *
 * @param {{ series: Series[], tag: string, hidden?:string[], toggle?:(name:string)=>void }} props - The lines, and the element
 * to render as
 * @returns {Markup} The legend
 */
const Legend = ({ series, tag, hidden, toggle }) =>
  html`<${tag} class="legend">
    ${series.map((item, index) => {
      const key = html`<span
        ><i
          class=${`swatch s${(index % PALETTE_SIZE) + 1}`}
          aria-hidden="true"
        ></i
        >${item.label}</span
      >`;
      return toggle
        ? html`<button
            type="button"
            class="small ghost"
            aria-pressed=${!hidden?.includes(item.label)}
            onClick=${() => toggle(item.label)}
          >
            ${key}
          </button>`
        : key;
    })}
  <//>`;

/**
 * Time-series line chart on uPlot. Purely visual: `summary` is its accessible
 * name, and pages show the numbers as text or tables next to it. A `caption`
 * names what the chart shows above it; charts with several lines get a legend
 * below.
 *
 * @param
 * {{ x: number[], series: Series[], summary: string, caption?: Markup, height?: number | 'auto', spark?: boolean, format?: (value: number) => string, min?: number, max?: number, windowMs?: number }}
 * props - Times in ms since the epoch, the lines, an accessible summary, a
 * visible caption, and the drawing options
 * @returns {Markup} The chart figure
 */
export const LineChart = ({
  x,
  series,
  summary,
  caption,
  height = 180,
  spark = false,
  format,
  min,
  max,
  windowMs,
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
    /** CSS-sized charts follow the root font size on resize too. */
    const pixels = () => (height === 'auto' ? element.clientHeight : height);
    const options = { series, spark, format, min, max, windowMs };
    const instance = new uPlot(
      chartOptions(
        { ...options, height: pixels(), compact: height === 'auto' },
        width()
      ),
      chartData(x, series),
      element
    );
    chart.current = instance;
    const observer = new ResizeObserver(() => {
      instance.setSize({ width: width(), height: pixels() });
    });
    observer.observe(element);

    return () => {
      observer.disconnect();
      instance.destroy();
      chart.current = null;
    };
  }, [`${series.length}:${spark}:${height}:${min}:${max}:${windowMs}`]);

  useEffect(() => {
    chart.current?.setData(chartData(x, series));
  }, [x, series]);

  return html`<figure class="chart-figure">
    ${caption ? html`<figcaption class="chart-caption">${caption}</figcaption>` : null}
    <div
      ref=${host}
      class=${spark ? 'chart spark' : 'chart'}
      role="img"
      aria-label=${summary}
    ></div>
    ${spark || series.length < 2 ? null : html`<${Legend} series=${series} tag=${caption ? 'div' : 'figcaption'} />`}
  </figure>`;
};

/** Calculate segment offsets after hiding series.
 * @param {{series: Series[],labels:string[],hidden:string[],horizontal:boolean}} props - Chart inputs
 * @returns Bars in display order
 */
const countBars = ({ series, labels, hidden, horizontal }) => {
  const visible = series
    .map((item, index) => ({ ...item, index }))
    .filter(item => !hidden.includes(item.label));
  const points = horizontal
    ? visible.map(item => ({ label: item.label, items: [item] }))
    : labels.map(label => ({ label, items: visible }));
  const bars = points.map(({ label, items }, i) => {
    let total = 0;
    const segments = items.map(({ label: name, values, index }) => {
      const value = horizontal
        ? values.reduce((/** @type {number} */ sum, n) => sum + (n ?? 0), 0)
        : (values[i] ?? 0);
      const start = total;
      total += value;
      return { value, start, index, name };
    });
    return { label, total, segments };
  });
  return { bars, visible };
};

/** Compare aligned counts as stacks or horizontal totals with stable colour keys.
 * @param {{series: Series[],labels:string[],hidden:string[],toggle:(name:string)=>void,horizontal:boolean,summary:string}} props - Chart and legend state
 * @returns {Markup} Count chart
 */
export const CountChart = ({
  series,
  labels,
  hidden,
  toggle,
  horizontal,
  summary,
}) => {
  const { bars, visible } = countBars({ series, labels, hidden, horizontal });
  const max = Math.max(1, ...bars.map(bar => bar.total));
  return html`<figure class="chart-figure">
    <figcaption class="chart-caption">${summary}</figcaption>
    ${
      visible.length
        ? html`<div class="count-axis small muted">
              <span
                >${horizontal ? 'Operation or path' : 'Interval start'} ·
                Calls</span
              ><span>0 – ${max}</span>
            </div>
            <div class=${horizontal ? 'count-horizontal' : 'count-stacks'}>
              ${bars.map(({ label, total, segments }) => {
                const tip = horizontal
                  ? `${label} · ${total} calls`
                  : [
                      label,
                      ...segments.map(s => `${s.name} · ${s.value}`),
                    ].join(' | ');
                return html`<${Tooltip} content=${tip}
                  ><span
                    class="count-point"
                    role="img"
                    aria-label=${tip}
                    tabindex="0"
                  >
                    ${horizontal ? html`<span>${label}</span>` : null}
                    <svg
                      viewBox=${horizontal ? `0 0 ${max} 1` : `0 0 1 ${max}`}
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      ${segments.map(({ value, start, index }) => html`<rect class=${`s${index + 1}`} y=${horizontal ? 0 : max - start - value} width=${horizontal ? value : 1} height=${horizontal ? 1 : value} />`)}
                    </svg>
                    ${horizontal ? total : null}
                  </span><//
                >`;
              })}
            </div>
            ${horizontal ? null : html`<div class="count-axis small muted">${[0, Math.floor(labels.length / 2), labels.length - 1].map(i => html`<span>${labels[i]}</span>`)}</div>`}`
        : html`<p>Select a series to show calls.</p>`
    }
    <${Legend} series=${series} tag="div" hidden=${hidden} toggle=${toggle} />
  </figure>`;
};
