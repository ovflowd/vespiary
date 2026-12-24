import { enc, examples, intArg } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatBytes, formatTime } from '../format.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, Io, Output } from '../types.d.ts' */

/**
 * Milliseconds in the unit that reads best.
 *
 * @param {number | null | undefined} ms - A duration
 * @returns {string} Such as `12 ms`, `45s`, `3m`, `20h` or `3d`, `-` without
 * one
 */
export const formatMs = ms => {
  if (ms === null || ms === undefined) {
    return '-';
  }

  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }

  if (ms < 120_000) {
    return `${Math.round(ms / 1000)}s`;
  }

  if (ms < 2 * 3_600_000) {
    return `${Math.round(ms / 60_000)}m`;
  }

  if (ms < 48 * 3_600_000) {
    return `${Math.round(ms / 3_600_000)}h`;
  }

  return `${Math.round(ms / 86_400_000)}d`;
};

/**
 * How long a connection was up before it ended.
 *
 * @param {any} row - A disconnect
 * @returns {string} The duration
 */
const upCell = row => formatMs(row.upMs);

/** @type {Column[]} */
const DISCONNECT_COLUMNS = [
  { key: 'at', format: 'time' },
  { key: 'reason' },
  { key: 'code', align: 'right' },
  { key: 'up', get: upCell, align: 'right' },
];

/** @type {Column[]} */
const CALL_COLUMNS = [
  { key: 'direction' },
  { key: 'key', label: 'op or path' },
  { key: 'total', align: 'right' },
  { key: 'failed', label: 'errors', align: 'right' },
  { key: 'timedOut', label: 'timed out', align: 'right' },
];

/**
 * The round trips as one line.
 *
 * @param {any} latency - The view's `latency`
 * @returns {string} Such as `12 ms (avg 10 ms, p95 20 ms, 40 pings)`
 */
const latencyLine = latency =>
  latency.samples
    ? `${formatMs(latency.lastMs)} (avg ${formatMs(latency.avgMs)}, p95 ${formatMs(latency.p95Ms)}, ${latency.samples} pings)`
    : '-';

/**
 * Frames and bytes each way as one line.
 *
 * @param {any} traffic - The view's `traffic`
 * @returns {string} Such as `in 12 frames, 3.1 KiB; out 9 frames, 1.0 KiB`
 */
const trafficLine = traffic =>
  `in ${traffic.messagesIn} frames, ${formatBytes(traffic.bytesIn)}; ` +
  `out ${traffic.messagesOut} frames, ${formatBytes(traffic.bytesOut)}`;

/**
 * The heartbeat as one line, from either end.
 *
 * @param {any} view - The tunnel's view
 * @returns {string} When the last ping or pong was, and how often
 */
const heartbeatLine = view => {
  const { heartbeat } = view;

  if ('lastPongAt' in heartbeat) {
    return `last pong ${formatTime(heartbeat.lastPongAt)}, a ping every ${formatMs(heartbeat.pingMs)}`;
  }

  return `last ping ${formatTime(heartbeat.lastPingAt)}, reconnects after ${formatMs(heartbeat.silenceMs)} of silence`;
};

/**
 * The calls by op or path, both ways, as table rows.
 *
 * @param {any} view - The tunnel's view
 * @param {boolean} primary - Whether the view is the primary's
 * @returns {any[]} One row per op or path
 */
const callRows = (view, primary) => {
  const asked = primary ? 'to node' : 'from primary';
  const made = primary ? 'from node' : 'to primary';

  return [
    ...Object.entries(view.calls).map(([key, counts]) => ({
      direction: asked,
      key,
      ...counts,
    })),
    ...Object.entries(view.requests).map(([key, counts]) => ({
      direction: made,
      key,
      ...counts,
    })),
  ];
};

/**
 * The SSH connection a tunnel goes through, as one line.
 *
 * @param {any} forward - The view's `forward`
 * @returns {string} Such as `me@203.0.113.7, up since 3h ago`, or why it is
 * down
 */
const forwardLine = ({ target, state, since, error }) => {
  if (state === 'connected') {
    return `${target}, up since ${formatTime(since)}`;
  }

  return error
    ? `${target}, down since ${formatTime(since)}. ${error}`
    : `${target}, connecting`;
};

/**
 * The lines only the primary's view has.
 *
 * @param {any} view - `GET /nodes/:id/tunnel`
 * @returns {[string, unknown][]} The pairs
 */
const hubPairs = view => [
  ['node', view.nodeId],
  ...(view.forward
    ? [
        /** @type {[string, string]} */ ([
          'SSH connection',
          forwardLine(view.forward),
        ]),
      ]
    : []),
  ['address', view.remoteAddress],
  [
    view.state === 'connected' ? 'up since' : 'down since',
    formatTime(view.state === 'connected' ? view.since : view.downSince),
  ],
  ['version', view.version],
  ['ops', view.ops],
];

/**
 * The lines only a satellite's own view has.
 *
 * @param {any} view - `GET /cluster/tunnel`
 * @returns {[string, unknown][]} The pairs
 */
const clientPairs = view => {
  const { retry } = view;
  const next = retry.nextAt ? `, next try ${formatTime(retry.nextAt)}` : '';

  return [
    ['primary', view.primary],
    ['up since', formatTime(view.since)],
    ['retry', `${retry.failures} failed in a row${next}`],
    ['last error', view.lastError?.message],
  ];
};

/** Print the listener and recent activity across all satellites.
 * @param {Output} out - The output layer
 * @param {any} view - Hub summary
 */
const printHub = (out, view) => {
  out.pairs([
    ['Tunnel', view.listening ? 'listening' : 'not listening'],
    ['URL', view.url],
    ['authentication', view.authentication],
    ['connected', view.connected],
    ['tracked since', formatTime(view.trackedSince)],
  ]);
  out.table(
    view.satellites,
    [
      { key: 'name' },
      { key: 'state' },
      {
        key: 'latency',
        /** Last ping round trip.
         * @param {any} row - Satellite
         * @returns {string} Latency
         */
        get: row => formatMs(row.latencyMs),
      },
      { key: 'since', format: 'time' },
      { key: 'lastReconnect', format: 'time' },
    ],
    { empty: 'No satellites connected' }
  );
  if (view.traffic) {
    for (const period of ['hour', 'day']) {
      const traffic = view.traffic[period];
      out.line(
        `Last ${period} · ${traffic.total} calls, ${traffic.errors} errors, ${formatBytes(traffic.bytesIn)} in, ${formatBytes(traffic.bytesOut)} out`
      );
      out.table(callRows(traffic, true), CALL_COLUMNS, { empty: 'No calls' });
    }
  }
  out.line('Recent connections');
  out.table(
    view.events,
    [
      { key: 'at', format: 'time' },
      { key: 'nodeId' },
      { key: 'event' },
      { key: 'reason' },
    ],
    { empty: 'none yet' }
  );
};

/**
 * Prints a tunnel's view: the facts, then its disconnects and its calls.
 *
 * @param {Output} out - The output layer
 * @param {any} view - Either end's view
 * @returns {void}
 */
export const printTunnel = (out, view) => {
  if (view.transport === 'hub') {
    printHub(out, view);
    return;
  }
  if (view.transport === 'https') {
    out.pairs([
      ['transport', 'https (no tunnel: cluster.transport is https)'],
      ['primary', view.primary],
    ]);

    return;
  }

  const primary = 'nodeId' in view;

  out.pairs([
    ['state', view.state],
    ...(primary ? hubPairs(view) : clientPairs(view)),
    ['latency', latencyLine(view.latency)],
    ['heartbeat', heartbeatLine(view)],
    ['reconnects', view.reconnects],
    [
      'in flight',
      primary
        ? `to node: ${view.inFlight.calls}, from node: ${view.inFlight.requests}`
        : `to primary: ${view.inFlight.requests}, answering: ${view.inFlight.answering}`,
    ],
    ['traffic', trafficLine(view.traffic)],
  ]);
  out.line();
  out.line('Disconnects');
  out.table(view.disconnects, DISCONNECT_COLUMNS, { empty: 'none yet' });
  out.line();
  out.line('Calls');
  out.table(callRows(view, primary), CALL_COLUMNS, { empty: 'none yet' });
};

/**
 * Registers `nodes tunnel`: a satellite's tunnel, from its primary by id, or
 * on a satellite its own end.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} nodes - The `nodes` command
 * @returns {void}
 */
export const registerNodeTunnel = (io, nodes) => {
  const command = nodes
    .command('tunnel')
    .option('--history', 'show retained sessions on this listener')
    .option(
      '--offset <n>',
      'skip this many sessions with --history',
      intArg({ min: 0, max: 2147483647 })
    )
    .argument(
      '[id]',
      "a satellite's node id, on its primary; omit for the local hub or satellite"
    )
    .description(
      "local tunnel or a satellite's tunnel: state, round trips, disconnects, traffic and calls"
    );

  examples(command, [
    'vespiary nodes tunnel n_abc123',
    'vespiary nodes tunnel --json',
  ]);

  bind(io, clientOptions(command), async (ctx, id) => {
    const client = await ctx.client();
    if (ctx.opts.history) {
      const page = await client.get('/cluster/tunnel/sessions', {
        node: id,
        hours: 0,
        limit: 20,
        offset: ctx.opts.offset,
      });
      ctx.out.result(page, data =>
        ctx.out.table(
          data.sessions,
          [
            { key: 'nodeId' },
            { key: 'connectedAt', format: 'time' },
            { key: 'disconnectedAt', format: 'time' },
            { key: 'durationMs' },
            { key: 'reason' },
            { key: 'remoteKind' },
            { key: 'version' },
          ],
          { empty: 'No sessions' }
        )
      );
      return;
    }
    const path = id ? `/nodes/${enc(id)}/tunnel` : '/cluster/tunnel';
    const view = await client.get(path);

    ctx.out.result(view, data => printTunnel(ctx.out, data));
  });
};
