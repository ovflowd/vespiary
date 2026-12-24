import { invalid } from '#core/errors.mjs';
import { cutText } from '#core/text.mjs';
import { jobCapacityText } from '#executor/capacity.mjs';

import { NODE_ERROR_EXCERPT } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatBytes, formatPercent } from '../format.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, Io, Output } from '../types.d.ts' */

/** @type {Column[]} */
const EXECUTOR_COLUMNS = [
  { key: 'id' },
  { key: 'provider' },
  { key: 'phase' },
  { key: 'pid', align: 'right' },
  { key: 'agentPid', label: 'agent pid', align: 'right' },
  { key: 'stopping', format: 'flag' },
  { key: 'worktree' },
];

/** @type {Column[]} */
const PROCESS_COLUMNS = [
  { key: 'id', label: 'job' },
  { key: 'cpu', from: 'cpuPct', format: 'percent', align: 'right' },
  {
    key: 'rss',
    label: 'memory',
    from: 'rssBytes',
    format: 'bytes',
    align: 'right',
  },
  {
    key: 'disk',
    label: 'worktree',
    from: 'diskBytes',
    format: 'bytes',
    align: 'right',
  },
  { key: 'processes', align: 'right' },
];

/**
 * A usage row's cost in dollars.
 *
 * @param {any} row - The usage row
 * @returns {string} The cost, such as `$1.20`
 */
const costCell = row => `$${Number(row.costUsd ?? 0).toFixed(2)}`;

/** @type {Column[]} */
const USAGE_COLUMNS = [
  { key: 'period' },
  { key: 'key', label: 'provider' },
  { key: 'inputTokens', label: 'input', align: 'right' },
  { key: 'outputTokens', label: 'output', align: 'right' },
  { key: 'costUsd', label: 'cost', get: costCell, align: 'right' },
];

/**
 * Registers `vespiary executor`: the jobs this node runs right now.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerExecutor = (io, program) => {
  const command = program
    .command('executor')
    .description("this node's swarm executor: capacity and running jobs");

  bind(io, clientOptions(command), async ctx => {
    const client = await ctx.client();
    const status = await client.get('/executor');

    ctx.out.result(status, data => {
      ctx.out.pairs([
        ['node', data.nodeId],
        ['executor', data.running ? 'running' : 'stopped'],
        [
          'capacity',
          data.jobCapacity
            ? jobCapacityText(data.jobCapacity)
            : (data.capacity ?? '-'),
        ],
        ['launcher', data.launcher ?? '-'],
      ]);
      ctx.out.line();
      ctx.out.table(data.jobs ?? [], EXECUTOR_COLUMNS, {
        empty: 'no jobs running on this node',
      });
    });
  });
};

/**
 * The host lines of the metrics overview.
 *
 * @param {any} host - The host metrics, or null
 * @returns {[string, string][]} CPU, memory, temperature and disks
 */
const hostPairs = host => {
  if (!host) {
    return [
      ['cpu', '-'],
      ['memory', '-'],
      ['temperature', '-'],
      ['disks', '-'],
    ];
  }

  const disks = host.disks
    ?.map(
      (/** @type {any} */ disk) => `${disk.mount} ${formatPercent(disk.pct)}`
    )
    .join(', ');

  return [
    [
      'cpu',
      `${formatPercent(host.cpu.pct)} of ${host.cpu.cores} cores, load ${host.load.join(' ')}`,
    ],
    [
      'memory',
      `${formatBytes(host.memory.used)} of ${formatBytes(host.memory.total)} used`,
    ],
    [
      'temperature',
      host.temperature?.main === null ? '-' : `${host.temperature.main} °C`,
    ],
    ['disks', disks || '-'],
  ];
};

/**
 * How late the daemon answers, and why once that lasts.
 *
 * @param {any} delay - The event loop delay, or nothing from an older daemon
 * @returns {[string, string][]} The lines
 */
const delayPairs = delay =>
  delay
    ? [
        [
          'response delay',
          `${delay.p99} ms for the slowest 1%, ${delay.max} ms at most`,
        ],
        ...(delay.cause
          ? [/** @type {[string, string]} */ (['slow because', delay.cause])]
          : []),
      ]
    : [];

/**
 * Prints the metrics overview: host load, job processes and token usage.
 *
 * @param {Output} out - The output
 * @param {any} overview - `GET /metrics/overview`
 * @returns {void}
 */
const printOverview = (out, overview) => {
  out.pairs([
    ['node', overview.nodeId],
    ...hostPairs(overview.host),
    ...delayPairs(overview.eventLoop),
    ['approvals', `${overview.approvalsPending} pending`],
    ['requests', `${overview.requestsOpen} open`],
  ]);
  out.line();
  out.table(overview.processes?.jobs ?? [], PROCESS_COLUMNS, {
    empty: 'no jobs running on this node',
  });
  out.line();

  const rows = Object.entries(overview.usage ?? {}).flatMap(([period, list]) =>
    /** @type {any[]} */ (list).map(row => ({ period, ...row }))
  );

  out.table(rows, USAGE_COLUMNS, {
    empty: 'no token usage in the last 30 days',
  });
};

/**
 * Registers `vespiary metrics`: how loaded this node is.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerMetrics = (io, program) => {
  const command = program
    .command('metrics')
    .option(
      '--prometheus',
      'print the Prometheus exposition (GET /metrics) verbatim'
    )
    .description("host load, running jobs' CPU/memory/disk and token usage");

  bind(io, clientOptions(command), async ctx => {
    const client = await ctx.client();

    if (ctx.opts.prometheus) {
      const response = await client.send('GET', '/metrics', {
        headers: { accept: 'text/plain' },
      });
      const text = await response.text();

      if (!response.ok) {
        throw invalid(
          `GET /metrics: ${response.status} ${cutText(text, NODE_ERROR_EXCERPT)}`
        );
      }

      ctx.io.stdout.write(text);

      return;
    }

    const overview = await client.get('/metrics/overview');

    ctx.out.result(overview, data => printOverview(ctx.out, data));
  });
};

/**
 * Registers `vespiary executor` and `vespiary metrics`: what this node runs
 * right now and how loaded it is.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerNodeRuntimeCommands = (io, program) => {
  registerExecutor(io, program);
  registerMetrics(io, program);
};
