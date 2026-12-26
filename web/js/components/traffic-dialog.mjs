import { useState } from 'preact/hooks';

import { downloadBlob } from '../lib/download.mjs';
import { bytes, DASH, num } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { CountChart } from './chart.mjs';
import { Modal } from './dialog.mjs';
import { Disclosure } from './disclosure.mjs';
import { FilteredEmpty } from './filtered-empty.mjs';
import { SkeletonRow } from './skeleton.mjs';
import { DataTable } from './ui/data-table.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';
import { Time } from './ui/time.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @typedef {{total:number,failed:number,timedOut:number,series:number[],p50Ms:number|null,p95Ms:number|null,lastSeen:number,bytesIn:number,bytesOut:number}} Counts */
/** @typedef {{from:number,intervalMs:number,calls:Record<string,Counts>,requests:Record<string,Counts>}} WindowData */

const columns = /** @type {const} */ ({
  path: 'Operation or path',
  method: 'Method',
  total: 'Calls',
  errors: 'Errors',
  timedOut: 'Timeouts',
  rate: 'Error rate',
  p50Ms: 'p50 (ms)',
  p95Ms: 'p95 (ms)',
  bytesIn: 'Bytes in',
  bytesOut: 'Bytes out',
  lastSeen: 'Last seen',
});
const keys = /** @type {(keyof typeof columns)[]} */ (Object.keys(columns));

/** Keep the operation label intact and separate HTTP verbs for sorting.
 * @param {WindowData} view - Selected time range
 * @returns {(Counts & {
 * label: string, method: string, path: string, errors: number, rate: number
 * })[]} Rows ranked by call count
 */
const breakdown = view =>
  [view.calls, view.requests]
    .flatMap((group, index) =>
      Object.entries(group).map(([label, counts]) => {
        const space = index ? label.indexOf(' ') : -1;
        const errors = counts.failed + counts.timedOut;
        return {
          ...counts,
          label,
          method: space < 0 ? DASH : label.slice(0, space),
          path: label.slice(space + 1),
          errors,
          rate: (100 * errors) / counts.total,
        };
      })
    )
    .toSorted((a, b) => b.total - a.total);

/** @typedef {ReturnType<typeof breakdown>} Rows */

/** Use exact byte counts and unambiguous UTC dates for spreadsheets.
 * @param {Rows} rows - All filtered rows in display order
 */
const download = rows => {
  const lines = [
    Object.values(columns),
    ...rows.map(row =>
      keys.map(key => {
        if (key === 'lastSeen') {
          return row.lastSeen ? new Date(row.lastSeen).toISOString() : '';
        }
        if (key === 'rate') {
          return `${row.rate.toFixed(2)}%`;
        }
        return String(row[key] ?? '');
      })
    ),
  ];
  const csv = lines
    .map(line =>
      line
        .map(
          value =>
            `"${value.replace(/^\s*[=+@-]/, "'$&").replaceAll('"', '""')}"`
        )
        .join(',')
    )
    .join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  downloadBlob(blob, 'tunnel-calls.csv');
};

/** Align the five chart colours with their interval labels.
 * @param {Rows} rows - Ranked calls
 * @param {WindowData} view - Interval boundaries
 * @returns {{ length: number; labels: string[]; series: { label: string; values: number[]; }[]; }} Chart inputs
 */
const chartData = (rows, view) => {
  const length = rows[0].series?.length ?? 0;
  const labels = Array.from({ length }, (_, i) =>
    new Date(view.from + i * view.intervalMs).toLocaleString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      ...(view.intervalMs >= 3600000 ? { day: 'numeric', month: 'short' } : {}),
    })
  );
  const series = rows
    .slice(0, rows.length > 5 ? 4 : 5)
    .map(row => ({ label: row.label, values: row.series ?? [row.total] }));
  if (rows.length > 5) {
    const rest = rows.slice(4);
    series.push({
      label: `Remaining (${rest.length})`,
      values: series[0].values.map((_, i) =>
        rest.reduce((sum, row) => sum + (row.series?.[i] ?? row.total), 0)
      ),
    });
  }
  return { length, labels, series };
};

/** Group the tail to stay within the five chart colours.
 * @param {{rows:Rows,view:WindowData,range:Markup}} props - Ranked operations, timestamps and the range to choose
 * @returns {Markup} Chart and interval table
 */
const TrafficChart = ({ rows, view, range }) => {
  const [horizontal, setHorizontal] = useState(false);
  const [hidden, setHidden] = useState(/** @type {string[]} */ ([]));
  const { length, labels, series } = chartData(rows, view);
  const visible = series.filter(item => !hidden.includes(item.label));
  const total = visible.reduce(
    (sum, item) => sum + item.values.reduce((a, b) => a + b, 0),
    0
  );
  return html`<div class="row control-row" data-size="small">
      ${range}
      <button
        type="button"
        class="filter-chip"
        disabled=${!length}
        aria-pressed=${!horizontal && !!length}
        onClick=${() => setHorizontal(false)}
      >
        Over time
      </button>
      <button
        type="button"
        class="filter-chip"
        aria-pressed=${horizontal || !length}
        onClick=${() => setHorizontal(true)}
      >
        By operation
      </button>
    </div>
    <${CountChart}
      series=${series}
      labels=${labels}
      horizontal=${horizontal || !length}
      hidden=${hidden}
      toggle=${(/** @type {string} */ name) => setHidden(hidden.includes(name) ? hidden.filter(x => x !== name) : [...hidden, name])}
      summary=${`${num(total)} calls across ${visible.length} visible series`}
    />
    ${
      length && !horizontal
        ? html`<${Disclosure} label="View chart data as a table">
            <${DataTable}
              class="table-wrap stacked-table"
              caption="Calls over time"
              columns=${['Interval start', ...visible.map(item => item.label)]}
            >
              ${labels.map(
                (label, i) =>
                  html`<tr>
                    <th scope="row">${label}</th>
                    ${visible.map(item => html`<td data-label=${item.label}>${num(item.values[i])}</td>`)}
                  </tr>`
              )}
            <//><//
          >`
        : null
    }`;
};

const PAGE = 10;

/** The columns of the table on screen, by what sorts them. The export has the
 * rest apart. */
const shown = /** @type {const} */ ({
  label: 'Operation or path',
  total: 'Calls',
  errors: 'Errors',
  p95Ms: 'Latency p50 / p95',
  bytesIn: 'In',
  bytesOut: 'Out',
  lastSeen: 'Last seen',
});
const shownKeys = /** @type {(keyof typeof shown)[]} */ (Object.keys(shown));

/** Sort the filtered measurements by the activated column.
 * @param {Rows} rows - Matching rows
 * @returns {{
 * filtered: Rows, headers: {label: Markup, sort: string | undefined}[]
 * }} Headers and ordered results
 */
const useSorting = rows => {
  const [sort, setSort] = useState(/** @type {keyof typeof shown} */ ('total'));
  const [direction, setDirection] = useState(-1);
  const filtered = rows.toSorted((a, b) => {
    const x = a[sort] ?? -1;
    const y = b[sort] ?? -1;
    return (
      direction *
      (typeof x === 'string' ? x.localeCompare(String(y)) : x - Number(y))
    );
  });
  const arrow = direction === 1 ? ' ↑' : ' ↓';
  const order = direction === 1 ? 'ascending' : 'descending';
  const headers = shownKeys.map(key => ({
    label: html`<button
      type="button"
      class="small ghost"
      onClick=${() => {
        setDirection(key === sort ? -direction : 1);
        setSort(key);
      }}
    >
      ${shown[key]}${key === sort ? arrow : ''}
    </button>`,
    sort: key === sort ? order : undefined,
  }));
  return { filtered, headers };
};

/** @param {Rows[number]} row - Measurements
 * @returns {string} e.g. `3 (1.6%), 1 timed out` */
const errorText = ({ errors, timedOut, rate }) =>
  [
    errors ? `${num(errors)} (${rate.toFixed(1)}%)` : '0',
    timedOut && `${num(timedOut)} timed out`,
  ]
    .filter(Boolean)
    .join(', ');

/** Render only the requested page of sorted measurements.
 * @param {ReturnType<typeof useSorting>&{limit:number,reset:()=>void}} props - Visible range
 * @returns {Markup} Table or empty state
 */
const Results = ({ filtered, headers, limit, reset }) => html`
  ${
    filtered.length
      ? html`<${DataTable}
          class="table-wrap stacked-table"
          caption="Calls by operation or path"
          columns=${headers}
        >
          ${filtered.slice(0, limit).map(
            row =>
              html`<tr>
                <th
                  scope="row"
                  data-label=${shown.label}
                  class="break-anywhere"
                >
                  ${row.label}
                </th>
                <td data-label=${shown.total}>${num(row.total)}</td>
                <td data-label=${shown.errors}>${errorText(row)}</td>
                <td
                  data-label=${shown.p95Ms}
                  data-empty=${row.p95Ms === null || undefined}
                >
                  ${row.p95Ms === null ? DASH : `${row.p50Ms} / ${row.p95Ms} ms`}
                </td>
                <td data-label=${shown.bytesIn}>${bytes(row.bytesIn)}</td>
                <td data-label=${shown.bytesOut}>${bytes(row.bytesOut)}</td>
                <td data-label=${shown.lastSeen}>
                  <${Time} at=${row.lastSeen} compact />
                </td>
              </tr>`
          )}
        <//>`
      : html`<${FilteredEmpty} title="No matching calls" onReset=${reset} />`
  }
`;

/** Sort exact measurements before applying display rounding and pagination.
 * @param {{rows:Rows}} props - Operations in the selected window
 * @returns {Markup} Filters and results
 */
const TrafficTable = ({ rows }) => {
  const [search, setSearch] = useState('');
  const [only, setOnly] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const { filtered, headers } = useSorting(
    rows.filter(
      row =>
        (!only || row.errors) &&
        row.label.toLowerCase().includes(search.trim().toLowerCase())
    )
  );
  return html`<div class="row control-row traffic-filters" data-size="small">
      <input
        type="search"
        aria-label="Search calls"
        placeholder="Search operation or path"
        value=${search}
        onInput=${(/** @type {Event} */ event) => {
          setSearch(
            /** @type {HTMLInputElement} */ (event.currentTarget).value
          );
          setLimit(PAGE);
        }}
      />
      <label class="row"
        ><input
          type="checkbox"
          checked=${only}
          onChange=${() => {
            setOnly(!only);
            setLimit(PAGE);
          }}
        />Show only errors</label
      >
      <button
        type="button"
        class="small"
        disabled=${!filtered.length}
        onClick=${() => download(filtered)}
      >
        Export CSV
      </button>
    </div>
    <p class="small muted">
      Errors include timeouts. Latency uses up to 40 recent calls per row.
    </p>
    <${Results}
      filtered=${filtered}
      headers=${headers}
      limit=${limit}
      reset=${() => {
        setSearch('');
        setOnly(false);
        setLimit(PAGE);
      }}
    />
    ${filtered.length > limit ? html`<button type="button" onClick=${() => setLimit(limit + PAGE)}>${filtered.length - limit} more</button>` : null}`;
};

/** Keep the shared dialog mounted so native close restores trigger focus.
 * @param {{traffic?:Record<string,WindowData>,period:string,setPeriod:(value:string)=>void,error?:Error}} props - Hub snapshot and selected range
 * @returns {Markup} Traffic drilldown
 */
export const TrafficDialog = ({ traffic, period, setPeriod, error }) => {
  const view = traffic?.[period];
  const rows = view ? breakdown(view) : [];
  const range = html`<select
    aria-label="Call range"
    value=${period}
    onChange=${(/** @type {Event} */ event) => setPeriod(/** @type {HTMLSelectElement} */ (event.currentTarget).value)}
  >
    ${['hour', 'day', 'week'].map(name => html`<option value=${name}>Last ${name}</option>`)}
  </select>`;
  let body;
  if (error) {
    body = html`<${ErrorNotice} error=${error} />`;
  } else if (!traffic) {
    body = html`<${SkeletonRow} count=${5} />`;
  } else if (!view) {
    body = html`${range}
      <p>Traffic unavailable for this range.</p>`;
  } else if (!rows.length) {
    body = html`${range}
      <p class="muted">No calls in the last ${period}.</p>`;
  } else {
    body = html`<div class="card-flow" key=${period}>
      <${TrafficChart}
        rows=${rows}
        view=${view}
        range=${range}
      /><${TrafficTable} rows=${rows} />
    </div>`;
  }
  return html`<${Modal}
    open=${!!period}
    title="Calls by operation or path"
    class="traffic-dialog"
    size=${rows.length ? 'xl' : undefined}
    onClose=${() => setPeriod('')}
  >
    ${body}
  <//>`;
};
