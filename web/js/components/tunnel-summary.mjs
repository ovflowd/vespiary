import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { bytes, spacedDuration, num, DASH } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { TUNNEL_REFRESH_MS } from '../lib/tunnel.mjs';
import { CopyValue } from './buttons.mjs';
import { Disclosure } from './disclosure.mjs';
import { SelectField } from './fields.mjs';
import { Icon } from './icons.mjs';
import { PagingFooter, useWindowedList } from './paging.mjs';
import { SkeletonCard, SkeletonRow } from './skeleton.mjs';
import { Calls, TunnelBadge } from './tunnel-status.mjs';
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
            <p class="small muted">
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
  const max = Math.max(1, traffic.day.bytesIn, traffic.day.bytesOut);
  return html`<div class="card-flow">
    ${['hour', 'day'].map(period => {
      const row = traffic[period];
      return html`<div class="small">
        <strong>Last ${period}</strong> · ${num(row.total)} calls ·
        <${Badge} tone=${row.errors ? 'warn' : 'neutral'}
          >${num(row.errors)} errors<//
        >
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
        ${row.total ? html`<${Disclosure} label=${`Calls by operation or path · last ${period}`}><${Calls} view=${row} /><//>` : null}
      </div>`;
    })}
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
      ${row.firstConnection ? html`<${Badge}>first connection<//>` : null}
    </div>
    <div class="row wrap muted">
      ${!live ? html`<span>Ended <${Time} at=${row.disconnectedAt} /> · <${Badge}>${row.reason}<//></span>` : null}
      ${row.minMs !== null ? html`<span>${row.minMs}–${row.maxMs} ms</span>` : null}
      <span>${row.remoteKind}</span>
      <span class="break-anywhere">v${row.version}</span>
    </div>
  </li>`;
};

/** Last hour in five-minute intervals, independent of the page of results.
 * @param {{item:any,name:string}} props - Node activity
 * @returns {Markup} Uptime and flap count
 */
const Activity = ({ item, name }) => {
  const percent = Math.round(
    (item.uptime.reduce(
      (/** @type {number} */ total, /** @type {number} */ value) =>
        total + value,
      0
    ) *
      100) /
      12
  );
  return html`<div class="row wrap small break-anywhere">
    ${name}
    <svg width="96" height="24" viewBox="0 0 96 24" aria-hidden="true">
      ${item.uptime.map((/** @type {number} */ value, /** @type {number} */ i) => html`<rect x=${i * 8} y=${23 - value * 22} width="6" height=${1 + value * 22} fill="currentColor" rx="1" />`)}
    </svg>
    <span>${percent}% up · last hour</span>
    ${item.reconnects >= 3 ? html`<${Badge} tone="warn">${item.reconnects} reconnects in the last hour<//>` : null}
  </div>`;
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
  <div class="row wrap">
    ${
      !fixed
        ? html`<${SelectField}
            label="Node"
            value=${node}
            options=${[{ value: '', label: 'All nodes' }, ...nodes.map(entry => ({ value: entry.id, label: entry.name }))]}
            onChange=${(/** @type {string} */ id) => {
              setNode(id);
              setOffset(0);
            }}
          />`
        : null
    }
    <${SelectField}
      label="Time range"
      value=${hours}
      options=${[
        { value: '1', label: '1 h' },
        { value: '24', label: '24 h' },
        { value: '168', label: '7 d' },
        { value: '0', label: 'All retained' },
      ]}
      onChange=${(/** @type {string} */ range) => {
        setHours(range);
        setOffset(0);
      }}
    />
    ${
      hours !== '0' && !all
        ? html`<a
            href=${href(`/tunnel?history=all&node=${encodeURIComponent(node)}`)}
            >View all</a
          >`
        : null
    }
  </div>
`;

/** Show activity independently of pagination.
 * @param {{page:any,names:Map<string,string>}} props - Loaded results
 * @returns {Markup} Session list
 */
const Results = ({ page, names }) =>
  html`<div class="card-flow">
    ${page?.activity?.map((/** @type {any} */ item) => html`<${Activity} item=${item} name=${names.get(item.nodeId) ?? item.nodeName ?? item.nodeId} />`)}
    ${
      page?.sessions?.length
        ? html`<ol aria-label="Connection history" class="bar-list small">
            ${page.sessions.map((/** @type {any} */ row) => html`<${Session} key=${row.id} row=${row} name=${row.nodeName ?? names.get(row.nodeId) ?? row.nodeId} />`)}
          </ol>`
        : null
    }
    ${
      page && !page.sessions?.length
        ? html`<p class="muted small">No sessions in this range.</p>`
        : null
    }
  </div>`;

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
  const params = new URLSearchParams({
    hours,
    limit: String(limit),
    offset: String(offset),
    ...(node ? { node } : {}),
  }).toString();
  const history = useResource(
    signal => api.get(`/cluster/tunnel/sessions?${params}`, { signal }),
    [params],
    {
      events: ['node.tunnel', 'node.left'],
      intervalMs: TUNNEL_REFRESH_MS,
    }
  );
  const page = history.data;
  const names = new Map(nodes.map(entry => [entry.id, entry.name]));
  return html`<${Card} title=${all ? 'Session history' : 'Recent connections'}>
    <div class="card-flow">
      <${Filters}
        ...${{ all, fixed, nodes, node, hours, setNode, setHours, setOffset }}
      />
      <${ErrorNotice} error=${history.error} retry=${history.reload} />
      ${!page && !history.error ? html`<${SkeletonRow} count=${3} />` : null}
      ${page ? html`<${Results} page=${page} names=${names} />` : null}
      ${
        page?.more || offset
          ? html`<div class="row wrap">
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
    <div class="grid tunnel-columns">
      <${Satellites} view=${view} add=${add} />
      <${Card} title="Traffic"
        >${
          view.traffic
            ? html`<${Traffic} traffic=${view.traffic} />
                <p class="small muted">
                  Traffic since startup. Errors include timeouts.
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
