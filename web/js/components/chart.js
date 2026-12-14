import { useEffect, useRef } from "preact/hooks";
import uPlot from "uplot";

import { html } from "../lib/html.js";

/** @param {string} name */
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/**
 * @typedef {object} Series
 * @property {string} label
 * @property {(number | null)[]} values
 */

/**
 * Time-series line chart on uPlot. Purely visual: `summary` is its accessible name, and pages show the numbers as
 * text or tables next to it.
 * @param {{ x: number[], series: Series[], summary: string, height?: number, spark?: boolean,
 *   format?: (value: number) => string, min?: number, max?: number }} props  `x` in ms since epoch
 */
export function LineChart({ x, series, summary, height = 180, spark = false, format, min, max }) {
  const host = useRef(/** @type {HTMLDivElement | null} */ (null));
  const chart = useRef(/** @type {uPlot | null} */ (null));
  const shape = `${series.length}:${spark}:${height}:${min}:${max}`;

  useEffect(() => {
    const element = host.current;
    if (!element) return undefined;
    const colors = [1, 2, 3, 4, 5].map((index) => cssVar(`--chart-${index}`));
    const axisColor = cssVar("--muted");
    const gridColor = cssVar("--border");
    const tick = format ? (/** @type {uPlot} */ _u, /** @type {number[]} */ values) => values.map(format) : undefined;
    /** @type {uPlot.Options} */
    const options = {
      width: Math.max(element.clientWidth, 120),
      height,
      legend: { show: false },
      cursor: spark ? { show: false } : { y: false, points: { size: 6 } },
      scales: {
        x: { time: true },
        y: min !== undefined || max !== undefined ? { range: [min ?? 0, max ?? 100] } : {},
      },
      axes: spark
        ? [{ show: false }, { show: false }]
        : [
            { stroke: axisColor, grid: { stroke: gridColor, width: 1 }, ticks: { stroke: gridColor } },
            {
              stroke: axisColor,
              grid: { stroke: gridColor, width: 1 },
              ticks: { stroke: gridColor },
              values: tick,
              size: 60,
            },
          ],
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
    const instance = new uPlot(options, [x.map((at) => at / 1000), ...series.map((item) => item.values)], element);
    chart.current = instance;
    const observer = new ResizeObserver(() => {
      instance.setSize({ width: Math.max(element.clientWidth, 120), height });
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      instance.destroy();
      chart.current = null;
    };
  }, [shape]);

  useEffect(() => {
    chart.current?.setData([x.map((at) => at / 1000), ...series.map((item) => item.values)]);
  }, [x, series]);

  return html`<figure class="chart-figure">
    <div ref=${host} class=${spark ? "chart spark" : "chart"} role="img" aria-label=${summary}></div>
    ${
      spark || series.length < 2
        ? null
        : html`<figcaption class="legend">
            ${series.map(
              (item, index) =>
                html`<span><i class=${`swatch s${(index % 5) + 1}`} aria-hidden="true"></i>${item.label}</span>`,
            )}
          </figcaption>`
    }
  </figure>`;
}
