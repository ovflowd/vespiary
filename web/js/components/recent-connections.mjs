import { DASH, dateTime } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { Tooltip } from './tooltip.mjs';
import { stateOf, TunnelBadge } from './tunnel-status.mjs';
import { Badge } from './ui/badge.mjs';
import { DataTable } from './ui/data-table.mjs';
import { Time } from './ui/time.mjs';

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
          ><span data-state=${state} role="img" aria-label=${title}></span
        ><//>`;
      })} </span
    >${percent}%
  </span>`;
};

/**
 * How the node of a session is connected now, in the words of the page's
 * other tables. One that is no longer joined left for good.
 * @param {{row:any,node?:any}} props - Its latest session, and the node while joined
 * @returns {Markup} The badge
 */
const Status = ({ row, node }) => {
  if (row.disconnectedAt === null) {
    return html`<${Badge} tone="ok">Connected<//>`;
  }
  return node
    ? html`<${TunnelBadge}
        tunnel=${stateOf(node) === 'connected' ? { state: 'down', version: row.version } : node}
        health=${node.health}
      />`
    : html`<${Badge}>Left the cluster<//>`;
};

/** Pair each latest session with the entire range's coverage.
 * @param {{page:any,nodes:Map<string,any>}} props - Node summary page and the joined nodes
 * @returns {Markup} Responsive table
 */
export const RecentConnections = ({ page, nodes }) => {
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
      const node = nodes.get(row.nodeId);
      return html`<tr key=${row.nodeId}>
        <th scope="row" data-label=${columns[0]}>
          ${node?.name ?? row.nodeName ?? row.nodeId}
        </th>
        <td data-label=${columns[1]}>
          <${Status} row=${row} node=${node} />
          ${item?.reconnects >= 3 ? html`<${Badge} tone="warn">${item.reconnects} reconnects<//>` : null}
        </td>
        <td data-label=${columns[2]} data-empty=${!item || undefined}>
          ${item ? html`<${Uptime} uptime=${item.uptime} from=${page.from} to=${page.to} />` : DASH}
        </td>
        <td data-label=${columns[3]} data-empty=${!live || undefined}>
          ${live ? html`<${Time} at=${row.connectedAt} compact />` : DASH}
        </td>
        <td
          data-label=${columns[4]}
          data-empty=${row.minMs === null || undefined}
        >
          ${row.minMs === null ? DASH : `${row.minMs}–${row.maxMs} ms`}
        </td>
        <td data-label=${columns[5]}>${row.remoteKind}</td>
        <td data-label=${columns[6]}>v${row.version}</td>
      </tr>`;
    })}
  <//>`;
};
