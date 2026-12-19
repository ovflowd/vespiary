import { bytes, num } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { CopyValue } from './buttons.mjs';
import { Disclosure } from './disclosure.mjs';
import { Icon } from './icons.mjs';
import { Calls, ReasonBadge, TunnelBadge } from './tunnel-status.mjs';
import { Badge, Card, DataTable, Time } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

/** Link straight to the timings on either end of the tunnel.
 * @returns {Markup} Settings action
 */
export const TunnelSettings = () =>
  html`<a class="button" href=${href('/settings/cluster/tunnel')}
    ><${Icon} name="settings" />Tunnel settings</a
  >`;

/** List the last session and reconnect even after the connection drops.
 * @param {{nodes:any[]}} props - Joined satellites
 * @returns {Markup} Connection rows
 */
const Satellites = ({ nodes }) =>
  html`<${DataTable}
    caption="Satellite connections"
    columns=${['Satellite', 'Tunnel']}
  >
    ${nodes.map(
      node =>
        html`<tr>
          <td class="break-anywhere">${node.name}</td>
          <td>
            <${TunnelBadge} tunnel=${node} health=${node.health} />
            ${node.since ? html`<div class="small">Connected since <${Time} at=${node.since} /></div>` : null}
            <div class="small">
              Last reconnect <${Time} at=${node.lastReconnect} />
            </div>
          </td>
        </tr>`
    )}
  <//>`;

/** Show both windows with the detailed calls available on demand.
 * @param {{traffic:any}} props - Hub counters
 * @returns {Markup} Traffic totals
 */
const Traffic = ({ traffic }) =>
  html`<h3>Traffic</h3>
    ${['hour', 'day'].map(period => {
      const row = traffic[period];
      return html`<div>
        <strong>Last ${period}</strong>
        <div class="row wrap">
          <span>${num(row.total)} calls</span
          ><span>${bytes(row.bytesIn)} in</span
          ><span>${bytes(row.bytesOut)} out</span
          ><${Badge} tone=${row.errors ? 'warn' : 'neutral'}
            >${num(row.errors)} errors<//
          >
        </div>
        ${
          row.total
            ? html`<${Disclosure}
                label=${`Calls by operation or path · last ${period}`}
              >
                <${Calls} view=${row} />
              <//>`
            : null
        }
      </div>`;
    })}`;

/** The local tunnel endpoint and its activity, including before the first join.
 * @param {{view:any,onAdd:()=>void}} props - Hub summary and join action
 * @returns {Markup} The admin card
 */
export const TunnelSummary = ({ view, onAdd }) => {
  const names = new Map(
    view.satellites.map((/** @type {any} */ node) => [node.id, node.name])
  );
  return html`<${Card} title="Tunnel" actions=${html`<${TunnelSettings} />`}>
    <div class="card-flow">
      <div class="row wrap">
        <${Badge} tone=${view.listening ? 'ok' : 'warn'}
          >${view.listening ? 'Listening' : 'Not listening'}<//
        ><span>${view.authentication}</span>
      </div>
      <${CopyValue} value=${view.url} label="Copy URL" />
      <div class="row wrap">
        <strong
          >${view.connected ? `Connected satellites · ${view.connected}` : 'No satellites connected'}</strong
        >
        ${!view.connected ? html`<button type="button" onClick=${onAdd}><${Icon} name="plus" />Add a node</button>` : null}
      </div>
      ${view.satellites.length ? html`<${Satellites} nodes=${view.satellites} />` : null}
      ${
        view.traffic
          ? html`<${Traffic} traffic=${view.traffic} />
              <p class="muted small">
                Counted by minute since <${Time} at=${view.trackedSince} />.
                Errors include timeouts.
              </p>`
          : null
      }
      <h3>Recent connections</h3>
      ${
        view.events.length
          ? html`<${DataTable}
              caption="Connection history"
              columns=${['Satellite', 'Event']}
            >
              ${view.events.map(
                (/** @type {any} */ entry) =>
                  html`<tr>
                    <td class="break-anywhere">
                      ${names.get(entry.nodeId) ?? entry.nodeId}
                      <div class="small"><${Time} at=${entry.at} /></div>
                    </td>
                    <td>
                      ${entry.event}
                      ${entry.event === 'disconnected' ? html`<${ReasonBadge} reason=${entry.reason} />` : entry.reason}
                    </td>
                  </tr>`
              )}
            <//>`
          : html`<p class="muted small">No connection events yet.</p>`
      }
    </div><//
  >`;
};
