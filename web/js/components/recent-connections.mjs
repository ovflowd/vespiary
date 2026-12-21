import { DASH, dateTime } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { Tooltip } from './tooltip.mjs';
import { Badge, DataTable, Time } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

const columns = [
  'Node',
  'Status',
  'Uptime',
  'Connected since',
  'Latency',
  'Route',
  'Version',
];

/** Show coverage from oldest to newest, with local times for each interval.
 * @param {{uptime:number[],from:number,to:number}} props - Snapshot buckets and bounds
 * @returns {Markup} Segments and average
 */
const Uptime = ({ uptime, from, to }) => {
  const step = (to - from) / uptime.length;
  const percent = Math.round(
    (100 * uptime.reduce((sum, value) => sum + value, 0)) / uptime.length
  );
  return html`<span class="data-cell">
    <span class="uptime-bar">
      ${uptime.map((value, i) => {
        let state = 'Partial';
        if (value === 1) {
          state = 'Connected';
        } else if (value === 0) {
          state = 'Disconnected';
        }
        const title = `${dateTime(from + i * step)} – ${dateTime(from + (i + 1) * step)} · ${state} (${Math.round(value * 100)}%)`;
        return html`<${Tooltip} content=${title}
          ><span
            data-state=${state}
            role="img"
            aria-label=${title}
            tabindex="0"
          ></span
        ><//>`;
      })} </span
    >${percent}%
  </span>`;
};

/** Pair each latest session with the entire range's coverage.
 * @param {{page:any,names:Map<string,string>}} props - Node summary page
 * @returns {Markup} Responsive table
 */
export const RecentConnections = ({ page, names }) => {
  const activity = new Map(
    page.activity.map((/** @type {any} */ item) => [item.nodeId, item])
  );
  return html`<${DataTable}
    class="table-wrap stacked-table"
    caption="Recent connections"
    columns=${columns}
  >
    ${page.sessions.map((/** @type {any} */ row) => {
      const live = row.disconnectedAt === null;
      const item = activity.get(row.nodeId);
      return html`<tr key=${row.nodeId}>
        <th scope="row" data-label=${columns[0]}>
          ${names.get(row.nodeId) ?? row.nodeName ?? row.nodeId}
        </th>
        <td data-label=${columns[1]}>
          <${Badge} tone=${live ? 'ok' : 'neutral'}
            >${live ? 'Connected' : 'Disconnected'}<//
          >
          ${item?.reconnects >= 3 ? html`<${Badge} tone="warn">${item.reconnects} reconnects<//>` : null}
        </td>
        <td data-label=${columns[2]}>
          ${item ? html`<${Uptime} uptime=${item.uptime} from=${page.from} to=${page.to} />` : DASH}
        </td>
        <td data-label=${columns[3]}>
          ${live ? html`<${Time} at=${row.connectedAt} compact />` : DASH}
        </td>
        <td data-label=${columns[4]}>
          ${row.minMs === null ? DASH : `${row.minMs}–${row.maxMs} ms`}
        </td>
        <td data-label=${columns[5]}>${row.remoteKind}</td>
        <td data-label=${columns[6]}>v${row.version}</td>
      </tr>`;
    })}
  <//>`;
};
