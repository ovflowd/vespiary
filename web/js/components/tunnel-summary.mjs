import { api } from '../lib/api.mjs';
import { bytes, num, plural, DASH } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { TUNNEL_REFRESH_MS } from '../lib/tunnel.mjs';
import { CopyValue } from './buttons.mjs';
import { Disclosure } from './disclosure.mjs';
import { Icon } from './icons.mjs';
import { PagingFooter, useWindowedList } from './paging.mjs';
import { Skeleton } from './skeleton.mjs';
import { StatGrid } from './stat-grid.mjs';
import { Calls, ReasonBadge, TunnelBadge } from './tunnel-status.mjs';
import {
  Badge,
  Card,
  DataTable,
  Empty,
  Time,
  Stat,
  PageHeader,
} from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

/** Link straight to the timings on either end of the tunnel.
 * @returns {Markup} Settings action
 */
export const TunnelSettings = () =>
  html`<a class="button small" href=${href('/settings/cluster/tunnel')}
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
    return html`<td colspan="2"><${Skeleton} count=${1} /></td>`;
  }
  const calls = [
    ...Object.values(view.calls),
    ...Object.values(view.requests),
  ].reduce((sum, row) => sum + row.total, 0);
  return html`<td class="num">${num(calls)}</td>
    <td class="num nowrap">
      ${bytes(view.traffic.bytesIn + view.traffic.bytesOut)}
    </td>`;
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
    ${
      !view.connected
        ? html`<${Empty} title="No satellites connected"
            ><p>Join a node to this listener to see its activity.</p>
            ${add}<//
          >`
        : null
    }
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
              Calls and bytes include both directions since tracking began.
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
        <strong>Last ${period}</strong> · ${plural(row.total, 'call')} ·
        <${Badge} tone=${row.errors ? 'warn' : 'neutral'}
          >${plural(row.errors, 'error')}<//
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

/** Reveal the newest-first event buffer in short batches.
 * @param {{view:any}} props - Hub snapshot
 * @returns {Markup} Connection history
 */
const Connections = ({ view }) => {
  const { items, paging } = useWindowedList(view.events, '', 8);
  const names = new Map(
    view.satellites.map((/** @type {any} */ node) => [node.id, node.name])
  );
  return html`<${Card} title="Recent connections">
    ${
      items.length
        ? html`<div
            class="tunnel-log"
            tabindex="0"
            role="region"
            aria-label="Connection history"
          >
            <ol class="bar-list small">
              ${items.map(
                entry =>
                  html`<li>
                    <div class="row wrap break-anywhere">
                      <${Time} at=${entry.at} /><strong
                        >${names.get(entry.nodeId) ?? entry.nodeId}</strong
                      >
                      ${entry.event}
                      ${entry.event === 'disconnected' ? html`<${ReasonBadge} reason=${entry.reason} />` : entry.reason}
                    </div>
                  </li>`
              )}
            </ol>
            ${paging?.busy ? html`<${Skeleton} count=${2} />` : null}
            ${paging ? html`<${PagingFooter} paging=${paging} />` : null}
          </div>`
        : html`<${Empty} title="No connection events yet" />`
    }
  <//>`;
};

/** Summarize the two rolling windows beside the current connections.
 * @param {{view:any,add:Markup}} props - Hub snapshot and enrollment button
 * @returns {Markup} Listener dashboard
 */
const Hub = ({ view, add }) => {
  const hour = view.traffic?.hour;
  return html` <${StatGrid} class="tunnel-stats">
      <${Stat}
        label="Endpoint"
        value=${html`<${Badge} tone=${view.listening ? 'ok' : 'neutral'}>${view.listening ? 'Listening' : 'Idle'}<//>`}
      />
      <${Stat}
        label="Satellites connected"
        value=${num(view.connected)}
        hint=${`of ${num(view.satellites.length)}`}
      />
      <${Stat}
        label="Calls · last hour"
        value=${hour ? num(hour.total) : DASH}
        hint=${hour ? plural(hour.errors, 'error') : ''}
      />
      <${Stat}
        label="Traffic · last hour"
        value=${hour ? `${bytes(hour.bytesIn)} in` : DASH}
        hint=${hour ? `${bytes(hour.bytesOut)} out` : ''}
      />
    <//>
    <${Card} title="Listener address">
      <div class="row wrap small">
        <${CopyValue} value=${view.url} label="Copy" /><span class="muted"
          >${view.authentication}</span
        >
      </div>
    <//>
    <div class="grid tunnel-columns">
      <${Satellites} view=${view} add=${add} />
      <${Card} title="Traffic"
        >${
          view.traffic
            ? html`<${Traffic} traffic=${view.traffic} />
                <p class="small muted">
                  Tracked since <${Time} at=${view.trackedSince} />. Errors
                  include timeouts.
                </p>`
            : html`<${Empty} title="Traffic unavailable" />`
        }<//
      >
    </div>
    <${Connections} view=${view} />`;
};

/**
 * A satellite also reports transitional states that the hub does not see.
 * @param {{view:any}} props - Local satellite snapshot
 * @returns {Markup} Transport and primary address
 */
const PrimaryConnection = ({ view }) => {
  let tone = 'neutral';
  if (view.state === 'connected') {
    tone = 'ok';
  } else if (view.state === 'reconnecting') {
    tone = 'warn';
  }
  return html`<${Card} title="Primary connection">
    <p class="break-anywhere">
      This satellite uses
      ${view.transport === 'https' ? 'HTTPS' : html`a tunnel <${Badge} tone=${tone}>${view.state}<//>`}
      to reach ${view.primary}. Open Tunnel on the primary to see its listener
      and satellites.
    </p>
  <//>`;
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
  return html`<${PageHeader}
      title="Tunnel"
      description="Monitor connections and traffic between the primary and its satellites."
      ><${TunnelSettings} />${hub ? add : null}<//
    >
    <div class="stack">
      ${error}
      ${loading ? html`<${Skeleton} grid="stats tunnel-stats" /><${Skeleton} count=${6} />` : null}
      ${view && !hub ? html`<${PrimaryConnection} view=${view} />` : null}
      ${hub ? html`<${Hub} view=${view} add=${add} />` : null}
    </div>`;
};
