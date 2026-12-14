import { hasErrorCode } from '#core/errors.mjs';

import { enc, intArg } from '../arguments.mjs';
import { SAMPLE_COLUMNS } from '../columns.mjs';
import { bind, clientOptions } from '../context.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, Column, Io } from '../types.d.ts' */

const NODE_ID = 'node id (see vespiary nodes ls)';

const DRAINING = /** @type {const} */ ([
  ['drain', 'stop leasing new jobs on a node (running ones finish)'],
  ['undrain', 'let a node lease jobs again'],
]);

/**
 * The leader column: a star on the current leader.
 *
 * @param {any} row - The node
 * @returns {string} `*` for the leader, else empty
 */
const leaderCell = row => (row.leader ? '*' : '');

/** @type {Column[]} */
const NODE_COLUMNS = [
  { key: 'id' },
  { key: 'name' },
  { key: 'role' },
  { key: 'health' },
  { key: 'leader', get: leaderCell },
  { key: 'running', align: 'right' },
  { key: 'capacity', align: 'right' },
  { key: 'draining', format: 'yesNo' },
  { key: 'version' },
  { key: 'lastSeen', label: 'last seen', from: 'lastSeenAt', format: 'time' },
  { key: 'labels' },
];

/**
 * `GET /cluster/status` (health, leader) when the cluster module serves it,
 * else the plain node registry.
 *
 * @param {Client} client - The daemon
 * @returns {Promise<any>} The status, with at least `nodes`
 */
const clusterStatus = async client => {
  try {
    const status = await client.get('/cluster/status');

    return status;
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }

    const body = await client.get('/nodes');

    return { nodes: body.nodes };
  }
};

/**
 * Registers `nodes ls`, `samples` and `show`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} nodes - The `nodes` command
 * @returns {void}
 */
const registerListing = (io, nodes) => {
  const ls = nodes
    .command('ls')
    .alias('list')
    .description('list nodes with health and the leader');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const status = await clusterStatus(client);

    ctx.out.result(status, data => ctx.out.table(data.nodes, NODE_COLUMNS));
  });

  const samples = nodes
    .command('samples')
    .argument('<id>', NODE_ID)
    .option(
      '--limit <n>',
      'most recent samples',
      intArg({ min: 1, max: 10_000 })
    )
    .description("a node's CPU, memory and data disk over time");

  bind(io, clientOptions(samples), async (ctx, id) => {
    const client = await ctx.client();
    const body = await client.get(`/nodes/${enc(id)}/samples`, {
      limit: ctx.opts.limit,
    });

    ctx.out.result(body, data =>
      ctx.out.table(data.samples, SAMPLE_COLUMNS, { empty: 'no samples yet' })
    );
  });

  const show = nodes
    .command('show')
    .argument('<id>', NODE_ID)
    .description('show a node and its latest stats');

  bind(io, clientOptions(show), async (ctx, id) => {
    const client = await ctx.client();
    const node = await client.get(`/nodes/${enc(id)}`);

    ctx.out.result(node);
  });
};

/**
 * Registers `vespiary nodes`: cluster nodes.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerNodeCommands = (io, program) => {
  const nodes = program.command('nodes').description('cluster nodes');

  registerListing(io, nodes);

  for (const [name, description] of DRAINING) {
    const command = nodes
      .command(name)
      .argument('<id>', NODE_ID)
      .description(description);

    bind(io, clientOptions(command), async (ctx, id) => {
      const client = await ctx.client();
      const node = await client.post(`/nodes/${enc(id)}/${name}`);

      ctx.out.result(node, () =>
        ctx.out.success(
          `${node.name ?? id} ${node.draining ? 'draining' : 'accepting jobs'}`
        )
      );
    });
  }

  const rm = nodes
    .command('rm')
    .alias('remove')
    .argument('<id>', NODE_ID)
    .description('forget a node');

  bind(io, clientOptions(rm, { yes: true }), async (ctx, id) => {
    await ctx.confirm(`Remove node ${id} from the registry?`);

    const client = await ctx.client();

    await client.delete(`/nodes/${enc(id)}`);
    ctx.out.result({ id, deleted: true }, () =>
      ctx.out.success(`removed ${id}`)
    );
  });
};
