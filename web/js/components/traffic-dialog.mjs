import { useState } from 'preact/hooks';

import { bytes, dateTime, DASH, num } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { CountChart } from './chart.mjs';
import { Modal } from './dialog.mjs';
import { Disclosure } from './disclosure.mjs';
import { SkeletonRow } from './skeleton.mjs';
import { DataTable, ErrorNotice } from './ui.mjs';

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
 * @returns Rows ranked by call count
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
  const link = document.createElement('a');
  link.href = URL.createObjectURL(
    new Blob([csv], { type: 'text/csv;charset=utf-8' })
  );
  link.download = 'tunnel-calls.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};

/** Align the five chart colours with their interval labels.
 * @param {Rows} rows - Ranked calls
 * @param {WindowData} view - Interval boundaries
 * @returns Chart inputs
 */
const chartData = (rows, view) => {
  const length = rows[0].series?.length ?? 0;
  const dates = Array.from(
    { length },
    (_, i) => new Date(view.from + i * view.intervalMs)
  );
  const labels = dates.map(date =>
    date.toLocaleString(undefined, {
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
  return { length, dates, labels, series };
};

/** Group the tail to stay within the five chart colours.
 * @param {{rows:Rows,view:WindowData}} props - Ranked operations and timestamps
 * @returns {Markup} Chart and interval table
 */
const TrafficChart = ({ rows, view }) => {
  const [horizontal, setHorizontal] = useState(false);
  const [hidden, setHidden] = useState(/** @type {string[]} */ ([]));
  const { length, dates, labels, series } = chartData(rows, view);
  const visible = series.filter(item => !hidden.includes(item.label));
  const total = visible.reduce(
    (sum, item) => sum + item.values.reduce((a, b) => a + b, 0),
    0
  );
  return html`<div class="row control-row wrap">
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
              caption="Calls over time"
              columns=${['Interval start', ...visible.map(item => item.label)]}
            >
              ${dates.map(
                (date, i) =>
                  html`<tr>
                    <th scope="row">${dateTime(date.getTime())}</th>
                    ${visible.map(item => html`<td>${item.values[i]}</td>`)}
                  </tr>`
              )}
            <//><//
          >`
        : null
    }`;
};

const PAGE = 10;

/** Sort the filtered measurements by the activated column.
 * @param {Rows} rows - Matching rows
 * @returns Headers and ordered results
 */
const useSorting = rows => {
  const [sort, setSort] = useState(
    /** @type {keyof typeof columns} */ ('total')
  );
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
  const headers = keys.map(key => ({
    label: html`<button
      type="button"
      class="small ghost"
      onClick=${() => {
        setDirection(key === sort ? -direction : 1);
        setSort(key);
      }}
    >
      ${columns[key]}${key === sort ? arrow : ''}
    </button>`,
    sort: key === sort ? order : undefined,
  }));
  return { filtered, headers };
};

/** Render only the requested page of sorted measurements.
 * @param {ReturnType<typeof useSorting>&{limit:number}} props - Visible range
 * @returns {Markup} Table or empty state
 */
const Results = ({ filtered, headers, limit }) => html`
  ${
    filtered.length
      ? html`<${DataTable}
          caption="Calls by operation or path"
          columns=${headers}
        >
          ${filtered.slice(0, limit).map(
            row =>
              html`<tr>
                <th scope="row" class="break-anywhere">${row.path}</th>
                <td>${row.method}</td>
                <td>${num(row.total)}</td>
                <td>${num(row.errors)}</td>
                <td>${num(row.timedOut)}</td>
                <td>${row.rate.toFixed(2)}%</td>
                <td>${row.p50Ms ?? DASH}</td>
                <td>${row.p95Ms ?? DASH}</td>
                <td>${bytes(row.bytesIn)}</td>
                <td>${bytes(row.bytesOut)}</td>
                <td>${dateTime(row.lastSeen)}</td>
              </tr>`
          )}
        <//>`
      : html`<p role="status">No matching calls.</p>`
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
  return html`<div class="row wrap">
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
    <${Results} filtered=${filtered} headers=${headers} limit=${limit} />
    ${filtered.length > limit ? html`<button type="button" onClick=${() => setLimit(limit + PAGE)}>${filtered.length - limit} more</button>` : null}`;
};

/** Keep the shared dialog mounted so native close restores trigger focus.
 * @param {{traffic?:Record<string,WindowData>,period:string,setPeriod:(value:string)=>void,error?:Error}} props - Hub snapshot and selected range
 * @returns {Markup} Traffic drilldown
 */
export const TrafficDialog = ({ traffic, period, setPeriod, error }) => {
  const view = traffic?.[period];
  const rows = view ? breakdown(view) : [];
  const actions = html`<select
    aria-label="Call range"
    value=${period}
    onChange=${(/** @type {Event} */ event) => setPeriod(/** @type {HTMLSelectElement} */ (event.currentTarget).value)}
  >
    ${['hour', 'day', 'week'].map(range => html`<option value=${range}>Last ${range}</option>`)}
  </select>`;
  let body;
  if (error) {
    body = html`<${ErrorNotice} error=${error} />`;
  } else if (!traffic) {
    body = html`<${SkeletonRow} count=${5} />`;
  } else if (!view) {
    body = html`<p>Traffic unavailable for this range.</p>`;
  } else if (!rows.length) {
    body = html`<p>No calls in the last ${period}.</p>`;
  } else {
    body = html`<div class="card-flow" key=${period}>
      <${TrafficChart} rows=${rows} view=${view} /><${TrafficTable}
        rows=${rows}
      />
    </div>`;
  }
  return html`<${Modal}
    open=${!!period}
    title="Calls by operation or path"
    class="traffic-dialog"
    size="xl"
    actions=${actions}
    onClose=${() => setPeriod('')}
  >
    ${body}
  <//>`;
};
