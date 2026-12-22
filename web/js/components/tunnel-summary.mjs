import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { bytes, spacedDuration, num, DASH } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { TUNNEL_REFRESH_MS } from '../lib/tunnel.mjs';
import { CopyValue } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { PagingFooter, useWindowedList } from './paging.mjs';
import { RecentConnections } from './recent-connections.mjs';
import { SkeletonCard, SkeletonRow } from './skeleton.mjs';
import { TrafficDialog } from './traffic-dialog.mjs';
import { TunnelBadge } from './tunnel-status.mjs';
import {
  Badge,
  ErrorNotice,
  Card,
  DataTable,
  Time,
  Stat,
  PageHeader,
} from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

/** Link straight to the timings on either end of the tunnel.
 * @returns {Markup} Settings action
 */
export const TunnelSettings = () =>
  html`<a class="button" href=${href('/settings/cluster/tunnel')}
    ><${Icon} name="settings" />Tunnel settings</a
  >`;

/** Fetch lifetime counters only for the rows currently rendered.
 * @param {{node:any}} props - Joined satellite
 * @returns {Markup} Connection and activity
 */
const Counters = ({ node }) => {
  const stats = useResource(
    signal =>
      api.get(`/nodes/${encodeURIComponent(node.id)}/tunnel`, { signal }),
    [node.id],
    { intervalMs: TUNNEL_REFRESH_MS }
  );
  const view = stats.data;
  if (stats.error) {
    return html`<td colspan="2">
      <button class="small" type="button" onClick=${stats.reload}>
        Retry stats
      </button>
    </td>`;
  }
  if (!view) {
    return html`<td colspan="2"><${SkeletonRow} count=${1} /></td>`;
  }
  const calls = [
    ...Object.values(view.calls),
    ...Object.values(view.requests),
  ].reduce((sum, row) => sum + row.total, 0);
  return html`<td>${num(calls)}</td>
    <td>${bytes(view.traffic.bytesIn + view.traffic.bytesOut)}</td>`;
};

/** Pair the state and round trip with session times.
 * @param {{node:any}} props - Joined satellite
 * @returns {Markup} Satellite row
 */
const Satellite = ({ node }) => {
  return html`<tr>
    <th scope="row" class="break-anywhere">${node.name}</th>
    <td><${TunnelBadge} tunnel=${node} health=${node.health} /></td>
    <td>${node.since ? html`<${Time} at=${node.since} />` : DASH}</td>
    <td><${Time} at=${node.lastReconnect} /></td>
    <${Counters} node=${node} />
  </tr>`;
};

/** Keep disconnected satellites visible for diagnosis.
 * @param {{view:any,add:Markup}} props - Hub snapshot and enrollment button
 * @returns {Markup} Satellite table
 */
const Satellites = ({ view, add }) => {
  const { items, paging } = useWindowedList(view.satellites, '', 12);
  return html`<${Card} title="Satellites">
    ${!view.connected ? html`<div class="row wrap">No satellites connected ${add}</div>` : null}
    ${
      items.length
        ? html`<${DataTable}
              caption="Satellite connections"
              columns=${['Satellite', 'State / latency', 'Connected since', 'Last reconnect', 'Calls', 'Bytes']}
            >
              ${items.map(node => html`<${Satellite} key=${node.id} node=${node} />`)}
            <//>
            ${paging ? html`<${PagingFooter} paging=${paging} />` : null}
            <p class="card-footnote small muted">
              Calls and bytes include both directions since the listener started
              tracking each node.
            </p>`
        : null
    }
  <//>`;
};

/** Compare the two rolling totals on a common byte scale.
 * @param {{traffic:any}} props - Hub counters
 * @returns {Markup} Traffic bars
 */
const Traffic = ({ traffic }) => {
  const [period, setPeriod] = useState('');
  const max = Math.max(1, traffic.day.bytesIn, traffic.day.bytesOut);
  const recent = Date.now() - traffic.startedAt < 3_600_000;
  return html`<div class="card-flow">
    ${(recent ? ['day'] : ['hour', 'day']).map(range => {
      const row = traffic[range];
      return html`<div class="small">
        <strong>${recent ? 'Since startup' : `Last ${range}`}</strong>
        ${recent ? html` · <${Time} at=${traffic.startedAt} exact />` : null}
        ${['In', 'Out'].map(
          direction =>
            html`<div class="tunnel-bar" data-direction=${direction}>
              ${direction}
              <svg
                viewBox="0 0 100 8"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <rect
                  width=${(100 * row[`bytes${direction}`]) / max}
                  height="8"
                  rx="2"
                />
              </svg>
              ${bytes(row[`bytes${direction}`])}
            </div>`
        )}
        <button
          type="button"
          class="ghost small traffic-open"
          aria-haspopup="dialog"
          onClick=${() => setPeriod(range)}
        >
          Calls by operation or path · ${num(row.total)} calls
          <${Badge} tone=${row.errors ? 'warn' : 'neutral'}
            >${num(row.errors)} errors<//
          >
          <span class="sr-only">
            · ${recent ? 'since startup' : `last ${range}`}</span
          >
        </button>
      </div>`;
    })}
    <${TrafficDialog}
      traffic=${traffic}
      period=${period}
      setPeriod=${setPeriod}
    />
  </div>`;
};

/** Keep the end time beside the cause, even when the row wraps.
 * @param {{row:any,name:string}} props - Session and satellite label
 * @returns {Markup} Session row
 */
const Session = ({ row, name }) => {
  const live = row.disconnectedAt === null;
  return html`<li class="card-flow">
    <div class="row wrap break-anywhere">
      <strong>${name}</strong>
      ${
        live
          ? html`<${Badge} tone="ok"
              ><span class="row live-indicator open"
                ><span class="live-dot" aria-hidden="true"></span>Connected
                now</span
              ><//
            >`
          : html`<${Badge}>Ended<//>`
      }
      <span>Connected <${Time} at=${row.connectedAt} /></span>
      <span
        >${live ? 'up for' : 'lasted'} ${spacedDuration(row.durationMs)}</span
      >
      ${row.firstConnection ? html`<${Badge}>First connection<//>` : null}
    </div>
    <div class="row wrap muted">
      ${!live ? html`<span>Ended <${Time} at=${row.disconnectedAt} /> · <${Badge}>${row.reason}<//></span>` : null}
      ${row.minMs !== null ? html`<span>${row.minMs}–${row.maxMs} ms</span>` : null}
      <span>${row.remoteKind}</span>
      <span class="break-anywhere">v${row.version}</span>
    </div>
  </li>`;
};

/** Reset pagination whenever a filter changes.
 * @param {{fixed?:string,all:boolean,nodes:any[],node:string,hours:string,setNode:(id:string)=>void,setHours:(value:string)=>void,setOffset:(n:number)=>void}} props - Filter state
 * @returns {Markup} History controls
 */
const Filters = ({
  all,
  fixed,
  nodes,
  node,
  hours,
  setNode,
  setHours,
  setOffset,
}) => html`
  ${
    !fixed && nodes.length > 1
      ? html`<select
          aria-label="Node"
          value=${node}
          onChange=${(/** @type {Event} */ event) => {
            setNode(
              /** @type {HTMLSelectElement} */ (event.currentTarget).value
            );
            setOffset(0);
          }}
        >
          <option value="">All nodes</option>
          ${nodes.map(entry => html`<option value=${entry.id}>${entry.name}</option>`)}
        </select>`
      : null
  }
  <select
    aria-label="Time range"
    value=${hours}
    onChange=${(/** @type {Event} */ event) => {
      setHours(/** @type {HTMLSelectElement} */ (event.currentTarget).value);
      setOffset(0);
    }}
  >
    <option value="1">1 h</option>
    <option value="24">24 h</option>
    <option value="168">7 d</option>
    <option value="0">All retained</option>
  </select>
  ${!all ? html`<a class="button ghost small" href=${href(`/tunnel?history=all&node=${encodeURIComponent(node)}`)}>View all</a>` : null}
`;

/** Keep individual sessions in the full history.
 * @param {{page:any,names:Map<string,string>,all:boolean}} props - Loaded results
 * @returns {Markup} Session list
 */
const Results = ({ page, names, all }) => {
  if (!page.sessions.length) {
    return html`<p class="muted small">No sessions in this range.</p>`;
  }
  if (!all) {
    return html`<${RecentConnections} page=${page} names=${names} />`;
  }
  return html`<ol aria-label="Connection history" class="bar-list small">
    ${page.sessions.map((/** @type {any} */ row) => html`<${Session} key=${row.id} row=${row} name=${row.nodeName ?? names.get(row.nodeId) ?? row.nodeId} />`)}
  </ol>`;
};

/** Refresh the selected history page when a satellite changes.
 * @param {{node:string,hours:string,all:boolean,limit:number,offset:number}} query - Filters and pagination
 * @returns History resource
 */
const useHistory = ({ node, hours, all, limit, offset }) => {
  const params = new URLSearchParams({
    hours,
    ...(!all && { view: 'nodes' }),
    limit: String(limit),
    offset: String(offset),
    ...(node ? { node } : {}),
  }).toString();
  return useResource(
    signal => api.get(`/cluster/tunnel/sessions?${params}`, { signal }),
    [params],
    {
      events: ['node.tunnel', 'node.left'],
      intervalMs: TUNNEL_REFRESH_MS,
    }
  );
};

/** Share persisted history between the listener and the node dialog.
 * @param {{nodes:any[],fixed?:string,initialNode?:string,all?:boolean}} props - Available nodes and optional fixed filter
 * @returns {Markup} Connection history
 */
export const Connections = ({
  nodes,
  fixed,
  initialNode = '',
  all = false,
}) => {
  const [node, setNode] = useState(fixed ?? initialNode);
  const [hours, setHours] = useState(all ? '0' : '24');
  const [offset, setOffset] = useState(0);
  const limit = hours === '0' ? 20 : 8;
  const history = useHistory({ node, hours, all, limit, offset });
  const page = history.data;
  const names = new Map(nodes.map(entry => [entry.id, entry.name]));
  const actions = html`<${Filters}
    ...${{ all, fixed, nodes, node, hours, setNode, setHours, setOffset }}
  />`;
  return html`<${Card}
    title=${all ? 'Session history' : 'Recent connections'}
    actions=${actions}
    class="filter-header"
  >
    <div class="card-flow">
      <${ErrorNotice} error=${history.error} retry=${history.reload} />
      ${!page && !history.error ? html`<${SkeletonRow} count=${3} />` : null}
      ${page ? html`<${Results} all=${all} page=${page} names=${names} />` : null}
      ${
        page?.more || offset
          ? html`<div class="row control-row wrap">
              <button
                type="button"
                disabled=${!offset}
                onClick=${() => setOffset(offset - limit)}
              >
                Newer
              </button>
              <span>Page ${offset / limit + 1}</span>
              <button
                type="button"
                disabled=${!page?.more}
                onClick=${() => setOffset(offset + limit)}
              >
                Older
              </button>
            </div>`
          : null
      }
    </div>
  <//>`;
};

/** Summarize the two rolling windows beside the current connections.
 * @param {{view:any,add:Markup}} props - Hub snapshot and enrollment button
 * @returns {Markup} Listener dashboard
 */
const Hub = ({ view, add }) => {
  const hour = view.traffic?.hour;
  return html` <div class="stats tunnel-stats">
      <${Stat}
        label="Endpoint"
        value=${view.listening ? 'Listening' : 'Idle'}
      />
      <${Stat}
        label="Satellites connected"
        value=${num(view.connected)}
        hint=${`of ${view.satellites.length}`}
      />
      <${Stat}
        label="Calls · last hour"
        value=${hour ? num(hour.total) : DASH}
        hint=${hour ? `${num(hour.errors)} errors` : ''}
      />
      <${Stat}
        label="Traffic · last hour"
        value=${hour ? `${bytes(hour.bytesIn)} in` : DASH}
        hint=${hour ? `${bytes(hour.bytesOut)} out` : ''}
      />
    </div>
    <div class="row wrap small">
      <${CopyValue} value=${view.url} label="Copy" /><span class="muted"
        >${view.authentication}</span
      >
    </div>
    <div class="grid equal-cards tunnel-columns">
      <${Satellites} view=${view} add=${add} />
      <${Card} title="Traffic"
        >${
          view.traffic
            ? html`<${Traffic} traffic=${view.traffic} />
                <p class="card-footnote small muted">
                  Errors include timeouts.
                </p>`
            : html`<p>Traffic unavailable.</p>`
        }<//
      >
    </div>
    ${view.trackedSince ? html`<p class="small muted">Tracked since <${Time} at=${view.trackedSince} exact /></p>` : null}
    <${Connections} nodes=${view.satellites} />`;
};

/** Show local activity without requiring a first join.
 * @param {{view:any,onAdd:()=>void,error?:Markup}} props - Local snapshot and enrollment action
 * @returns {Markup} Tunnel page content
 */
export const TunnelSummary = ({ view, onAdd, error }) => {
  const add = html`<button type="button" class="primary" onClick=${onAdd}>
    <${Icon} name="plus" />Add a node
  </button>`;
  const hub = view?.transport === 'hub';
  const loading = !view && !error;
  return html`<${PageHeader} title="Tunnel"
      ><${TunnelSettings} />${hub ? add : null}<//
    >
    ${error}
    ${loading ? html`<${SkeletonCard} shape="stat" label="Loading tunnel statistics" grid="stats tunnel-stats" /><${SkeletonRow} count=${6} />` : null}
    ${view && !hub ? html`<p>This satellite uses ${view.transport === 'https' ? 'HTTPS' : `a tunnel (${view.state})`} to reach ${view.primary}. Open Tunnel on the primary to see its listener and satellites.</p>` : null}
    ${hub ? html`<${Hub} view=${view} add=${add} />` : null}`;
};
