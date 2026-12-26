import {
  bytes,
  DASH,
  dateTime,
  duration,
  num,
  sentenceCase,
} from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { Entry, KeyValues } from './key-values.mjs';
import { Notice } from './notice.mjs';
import { Badge } from './ui/badge.mjs';
import { DataTable } from './ui/data-table.mjs';
import { Time } from './ui/time.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */

/**
 * Why a tunnel closed, as the hub and the satellite name it: the tone of its
 * badge and what it means.
 *
 * @type {Record<string, { tone: Tone, detail: string }>}
 */
const REASONS = {
  closed: {
    tone: 'neutral',
    detail: 'One end finished cleanly, as on a restart.',
  },
  'going-away': {
    tone: 'neutral',
    detail: 'The other end said it was shutting down.',
  },
  stopped: { tone: 'neutral', detail: 'This node shut down.' },
  shutdown: { tone: 'neutral', detail: 'The primary shut down.' },
  replaced: {
    tone: 'neutral',
    detail: 'The node opened a newer tunnel, which took over.',
  },
  dropped: {
    tone: 'warn',
    detail: 'Ended without a goodbye: a network drop or a crash.',
  },
  'missed-pong': {
    tone: 'warn',
    detail: 'The node missed a ping, so the primary dropped the connection.',
  },
  silence: {
    tone: 'warn',
    detail: 'No ping from the primary in time, so the node reconnected.',
  },
  revoked: {
    tone: 'danger',
    detail: 'The token lost access or the node was removed.',
  },
  'bad-frame': {
    tone: 'danger',
    detail: 'A frame the tunnel does not allow, so it was closed.',
  },
};

/** What a tunnel that is not open means, by why it is not. */
const DOWN = {
  dropped: {
    text: 'Down',
    tone: 'warn',
    detail:
      "Dropped, and not back yet: the node's calls go over HTTPS meanwhile, and the primary can't reach it.",
  },
  asleep: {
    text: 'Asleep',
    tone: 'neutral',
    detail: 'The node only shares files, so it may sleep without a fault.',
  },
  unseen: {
    text: 'No tunnel',
    tone: 'neutral',
    detail:
      "None since the primary started: the node polls over HTTPS (or its tunnel is held by another member), and the primary can't call it.",
  },
  reached: {
    text: 'Down',
    tone: 'warn',
    detail:
      "The primary's SSH connection to the machine is up, so the problem is on the machine. Is Vespiary running there?",
  },
};

/**
 * A satellite's tunnel state in a word, with how the dashboard reads it.
 *
 * @param {any} tunnel - The node's `tunnel` from /cluster/status
 * @returns {'connected' | 'reconnecting' | 'down'} The state
 */
export const stateOf = tunnel =>
  tunnel.state ?? (tunnel.connected ? 'connected' : 'down');

/**
 * Whether a tunnel is down that should be up: the primary saw it since it
 * started (`version` is set) and the node is not asleep. One never seen may
 * poll over HTTPS on purpose, or have its tunnel on another member.
 *
 * @param {{ tunnel?: any, health?: string }} node - The node's `tunnel` from
 * /cluster/status, and its health
 * @returns {boolean} True for one that dropped
 */
export const tunnelDropped = ({ tunnel, health }) =>
  Boolean(tunnel?.version) && stateOf(tunnel) === 'down' && health !== 'asleep';

/**
 * The primary's SSH connection to a node that cannot open it, when that is why
 * the tunnel is not up.
 *
 * @param {'connected' | 'reconnecting' | 'down'} state - The tunnel's state
 * @param {any} [forward] - The connection, for a node that has one
 * @returns {any} The connection, or null when it is not the cause
 */
const missingForward = (state, forward) => {
  const isCause =
    forward &&
    forward.state !== 'connected' &&
    (state === 'down' || (state === 'reconnecting' && forward.error));

  return isCause ? forward : null;
};

/**
 * A tunnel that waits for the primary's SSH connection to its node.
 *
 * @param {{ error: string | null, health?: string }} props - Why that is down,
 * null while the primary first tries, and the node's health
 * @returns {Markup} The badge
 */
const ForwardBadge = ({ error, health }) =>
  html`<${Badge}
    tone=${error && health !== 'asleep' ? 'warn' : 'neutral'}
    detail=${error ?? 'The primary is connecting to the machine.'}
    >${error ? 'SSH connection down' : 'Connecting'}<//
  >`;

/**
 * A satellite's tunnel on its card: connected with its last round trip,
 * reconnecting while calls wait for it, or why there is none, which is a
 * warning only for one that dropped.
 *
 * @param {{ tunnel: any, health?: string, forward?: any }} props - The node's
 * `tunnel` from /cluster/status, its health and its `forward` there: the
 * primary's SSH connection to a node that cannot open it
 * @returns {Markup} The badge
 */
export const TunnelBadge = ({ tunnel, health, forward }) => {
  const state = stateOf(tunnel);

  if (state === 'connected') {
    const ms = tunnel.latencyMs ?? null;

    return html`<${Badge}
      tone="ok"
      detail=${tunnel.since && `Up since ${dateTime(tunnel.since)}.${ms === null ? '' : ` The time is the last ping's round trip.`}`}
      >Connected${
        ms === null
          ? null
          : html`<span class="muted"
              >· <span class="sr-only">round trip</span> ${ms} ms</span
            >`
      }<//
    >`;
  }

  const missing = missingForward(state, forward);

  if (missing) {
    return html`<${ForwardBadge} error=${missing.error} health=${health} />`;
  }

  if (state === 'reconnecting') {
    return html`<${Badge}
      tone="warn"
      detail="Dropped a moment ago. Calls to the node wait for it to come back."
      >Reconnecting<//
    >`;
  }

  const quiet = health === 'asleep' ? 'asleep' : 'unseen';
  const idle = tunnelDropped({ tunnel, health }) ? 'dropped' : quiet;
  const why = forward && health === 'stale' ? 'reached' : idle;
  const { text, tone, detail } = DOWN[why];

  return html`<${Badge} tone=${tone} detail=${detail}>${text}<//>`;
};

/**
 * A disconnect's reason as a badge whose tooltip says what it means.
 *
 * @param {{ reason: string }} props - The reason
 * @returns {Markup} The badge
 */
export const ReasonBadge = ({ reason }) => {
  const known = REASONS[reason];

  return html`<${Badge}
    tone=${known?.tone ?? 'neutral'}
    detail=${known?.detail ?? 'Closed with a code this dashboard does not name.'}
    >${sentenceCase(reason.replaceAll('-', ' '))}<//
  >`;
};

/**
 * Round trips as one line.
 *
 * @param {any} latency - The view's `latency`
 * @returns {string} Such as `12 ms · avg 10 ms · p95 20 ms`
 */
const latencyText = latency =>
  latency.samples
    ? `${latency.lastMs} ms · avg ${latency.avgMs} ms · p95 ${latency.p95Ms} ms`
    : DASH;

/**
 * The ops a satellite announced beyond the base ones.
 *
 * @param {{ version: string | null, ops: string[] | null }} view - The
 * tunnel's view
 * @returns {string} The ops, or why there are none
 */
const opsText = ({ version, ops }) => {
  if (version === null) {
    return `${DASH} (not seen since the primary started)`;
  }

  if (ops === null) {
    return 'none (an older node)';
  }

  return ops.join(', ') || 'none';
};

/**
 * Frames and bytes one way.
 *
 * @param {number} frames - The frames
 * @param {number} size - Their bytes
 * @returns {string} Such as `120 frames, 1.2 MiB`
 */
const trafficText = (frames, size) => `${num(frames)} frames, ${bytes(size)}`;

/**
 * The disconnects a tunnel keeps, newest first.
 *
 * @param {{ disconnects: any[] }} props - The view's `disconnects`
 * @returns {Markup} The table, or a note when there were none
 */
const Disconnects = ({ disconnects }) => {
  if (disconnects.length === 0) {
    return html`<p class="muted small">No disconnects since it started.</p>`;
  }

  return html`<${DataTable}
    class="table-wrap stacked-table"
    caption="Recent disconnects"
    columns=${['When', 'Reason', 'Up for']}
  >
    ${disconnects.map(
      entry =>
        html`<tr>
          <th scope="row"><${Time} at=${entry.at} /></th>
          <td><${ReasonBadge} reason=${entry.reason} /></td>
          <td class="nowrap" data-label="Up for">${duration(entry.upMs)}</td>
        </tr>`
    )}
  <//>`;
};

/**
 * One row per op or path and direction.
 *
 * @param {any} view - The tunnel's view
 * @returns {{ direction: string, key: string, total: number, failed: number, timedOut: number }[]}
 * The rows
 */
const callRows = view => [
  ...Object.entries(view.calls).map(([key, counts]) => ({
    direction: 'to the node',
    key,
    ...counts,
  })),
  ...Object.entries(view.requests).map(([key, counts]) => ({
    direction: 'from the node',
    key,
    ...counts,
  })),
];

/**
 * The calls over a tunnel by op or path, both ways.
 *
 * @param {{ view: any }} props - The tunnel's view
 * @returns {Markup} The table, or a note when there were none
 */
export const Calls = ({ view }) => {
  const rows = callRows(view);
  if (rows.length === 0) {
    return html`<p class="muted small">No calls since it started.</p>`;
  }

  return html`<${DataTable}
    class="table-wrap stacked-table calls-table"
    caption="Calls by op or path"
    columns=${['Call', { label: 'Total', class: 'num' }, 'Errors']}
  >
    ${rows.map(
      row =>
        html`<tr>
          <th scope="row">
            <code class="small">${row.key}</code>
            <span class="muted small">${row.direction}</span>
          </th>
          <td class="num" data-label="Total">${num(row.total)}</td>
          <td data-label="Errors">${CallErrors(row)}</td>
        </tr>`
    )}
  <//>`;
};

/**
 * A call's failures and time-outs, or 0 when it had none.
 *
 * @param {{ failed: number, timedOut: number }} row - The call's counts
 * @returns {Markup | number} The badges, or 0
 */
const CallErrors = ({ failed, timedOut }) =>
  failed || timedOut
    ? html`<span class="row wrap">
        ${failed ? html`<${Badge} tone="warn">${num(failed)} failed<//>` : null}
        ${timedOut ? html`<${Badge} tone="warn">${num(timedOut)} timed out<//>` : null}
      </span>`
    : 0;

/**
 * The way to a node: the primary's SSH connection to its machine, or else the
 * address the node connects from.
 *
 * @param {{ view: any }} props - The tunnel's view
 * @returns {Markup} The entry
 */
const WayEntry = ({ view }) => {
  const { forward } = view;

  if (!forward) {
    return html`<${Entry} term="Address">${view.remoteAddress ?? DASH}<//>`;
  }

  const { target, state, since } = forward;

  return html`<${Entry} term="SSH connection"
    ><span class="break-anywhere">${target}</span>${
      state === 'connected' ? html`, up since <${Time} at=${since} />` : null
    }<//
  >`;
};

/**
 * What the primary saw of a satellite's tunnel since it started: its state,
 * where the node connects from, round trips, heartbeat, reconnects and
 * traffic, then the recent disconnects and the calls both ways.
 *
 * @param {{ view: any, health?: string, history?: Markup }} props - GET
 * /nodes/:id/tunnel, the node's health and the retained history
 * @returns {Markup} The details
 */
export const TunnelDetails = ({ view, health, history }) => {
  const missing = missingForward(view.state, view.forward);
  const ownChange = view.state === 'connected' ? view.since : view.downSince;
  const changedAt = missing ? missing.since : ownChange;
  const { timings } = view;

  return html`<div class="card-flow">
    ${
      view.forward?.error
        ? html`<${Notice} tone="warn">${view.forward.error}<//>`
        : null
    }
    <${KeyValues} small=${true}>
      <${Entry} term="State"
        ><${TunnelBadge}
          tunnel=${{ state: view.state, since: view.since, version: view.version, latencyMs: view.latency.lastMs }}
          health=${health}
          forward=${view.forward}
        />
        ${changedAt ? html` since <${Time} at=${changedAt} />` : null}<//
      >
      <${WayEntry} view=${view} />
      <${Entry} term="Vespiary">${view.version ?? DASH}<//>
      <${Entry} term="Announced ops">${opsText(view)}<//>
      <${Entry} term="Round trip">${latencyText(view.latency)}<//>
      <${Entry} term="Last pong"
        >${view.heartbeat.lastPongAt ? html`<${Time} at=${view.heartbeat.lastPongAt} />` : DASH},
        a ping every ${duration(view.heartbeat.pingMs)}<//
      >
      <${Entry} term="Reconnects">${num(view.reconnects)}<//>
      <${Entry} term="In flight"
        >${num(view.inFlight.calls)} to the node, ${num(view.inFlight.requests)}
        from it<//
      >
      <${Entry} term="Received"
        >${trafficText(view.traffic.messagesIn, view.traffic.bytesIn)}<//
      >
      <${Entry} term="Sent"
        >${trafficText(view.traffic.messagesOut, view.traffic.bytesOut)}<//
      >
      <${Entry} term="Counted since"><${Time} at=${view.trackedSince} /><//>
    <//>
    ${
      history ??
      html`<h3>Recent disconnects</h3>
        <${Disconnects} disconnects=${view.disconnects} />`
    }
    <h3>Calls</h3>
    <${Calls} view=${view} />
    <p class="muted small">
      Kept in memory since the primary started. Errors are error answers, a 404
      or a conflict included; an answer too large for the tunnel is repeated
      over HTTPS and counts as answered. Calls wait ${duration(timings.graceMs)}
      for a dropped tunnel and time out after
      ${duration(timings.callTimeoutMs)}; change both, and the ping interval,
      under Settings → Cluster.
    </p>
  </div>`;
};
