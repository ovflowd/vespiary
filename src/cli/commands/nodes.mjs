import { NODE_CAPABILITIES } from '#config/constants.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { jobCapacityText } from '#executor/capacity.mjs';

import { capabilityList, enc, examples, intArg } from '../arguments.mjs';
import { SAMPLE_COLUMNS } from '../columns.mjs';
import { bind, clientOptions } from '../context.mjs';
import { parseDurationSec } from '../values.mjs';
import { registerNodeFileCommands } from './node-files.mjs';
import { registerNodeTunnel } from './node-tunnel.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, Column, CommandContext, Io } from '../types.d.ts' */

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

/**
 * The tunnel column: a satellite's tunnel to the primary, blank for nodes
 * without one.
 *
 * @param {any} row - The node
 * @returns {string} `connected (12 ms)`, `reconnecting`, `down` or empty
 */
const tunnelCell = row => {
  const { tunnel } = row;

  if (!tunnel) {
    return '';
  }

  const state = tunnel.state ?? (tunnel.connected ? 'connected' : 'down');
  const latency = tunnel.latencyMs ? ` (${tunnel.latencyMs} ms)` : '';

  return `${state}${latency}`;
};

/**
 * The capacity column: the job limit a node applies and where it comes from,
 * or the configured capacity from a daemon too old to say.
 *
 * @param {any} row - The node
 * @returns {string} Such as `2 (cluster.capacity)`
 */
const capacityCell = row =>
  row.jobCapacity
    ? jobCapacityText(row.jobCapacity)
    : String(row.capacity ?? '-');

/** @type {Column[]} */
const NODE_COLUMNS = [
  { key: 'id' },
  { key: 'name' },
  { key: 'role' },
  { key: 'health' },
  { key: 'leader', get: leaderCell },
  { key: 'running', align: 'right' },
  { key: 'capacity', get: capacityCell },
  { key: 'draining', format: 'yesNo' },
  { key: 'capabilities' },
  { key: 'tunnel', get: tunnelCell },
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
 * Registers `nodes ls`, `samples`, `live` and `show`.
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

  const live = nodes
    .command('live')
    .argument('<id>', NODE_ID)
    .description('ask a node how it is, over its tunnel to the primary');

  bind(io, clientOptions(live), async (ctx, id) => {
    const client = await ctx.client();
    const body = await client.get(`/nodes/${enc(id)}/live`);

    ctx.out.result(body);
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
 * A node's capabilities as one line.
 *
 * @param {any} node - The node
 * @returns {string} e.g. `box: agents, files`
 */
const capabilityLine = node => {
  const list = node.capabilities?.length
    ? node.capabilities.join(', ')
    : 'none (runs no jobs, hosts nothing)';

  const description = `${node.name ?? node.id}: ${list}`;
  if (node.platform === 'win32') {
    return `${description} (Files only. Agent isolation, Docker, GPU setup and runners require Linux.)`;
  }
  if (node.platform === 'darwin') {
    return `${description} (Local model jobs only. Docker, GPU setup and runners require Linux.)`;
  }
  return description;
};

/**
 * Registers `nodes capabilities`: shows a node's capabilities, or switches
 * some on or off.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} nodes - The `nodes` command
 * @returns {void}
 */
const registerCapabilities = (io, nodes) => {
  const command = nodes
    .command('capabilities')
    .alias('caps')
    .argument('<id>', NODE_ID)
    .option(
      '--enable <capabilities>',
      `switch on: ${NODE_CAPABILITIES.join(', ')} (comma-separated)`,
      capabilityList
    )
    .option(
      '--disable <capabilities>',
      'switch off (comma-separated); without agents a node runs no jobs',
      capabilityList
    )
    .description('show or change what a node does (agents, runners, files)');

  examples(command, [
    'vespiary nodes capabilities n_abc123',
    'vespiary nodes capabilities n_abc123 --enable files --disable agents',
  ]);

  bind(io, clientOptions(command), async (ctx, id) => {
    const client = await ctx.client();
    const { enable, disable } = ctx.opts;
    const path = `/nodes/${enc(id)}`;
    const request =
      enable || disable
        ? client.patch(`${path}/capabilities`, {
            enable: enable ?? [],
            disable: disable ?? [],
          })
        : client.get(path);
    const node = await request;

    ctx.out.result(node, data => ctx.out.success(capabilityLine(data)));
  });
};

/**
 * Creates a node token and prints the command that joins the new machine,
 * once: the command on stdout, notes on stderr.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} [name] - The new node's name
 * @returns {Promise<void>}
 */
const addNode = async (ctx, name) => {
  const client = await ctx.client();
  const created = await client.post('/nodes/join-tokens', {
    name,
    capabilities: ctx.opts.capabilities ?? ['agents'],
    ...(ctx.opts.ttl ? { ttlSec: ctx.opts.ttl } : {}),
    ...(ctx.opts.joinUrl ? { url: ctx.opts.joinUrl } : {}),
  });

  ctx.out.result(created, data => {
    for (const warning of data.warnings) {
      ctx.out.warn(warning);
    }

    const note = ctx.out.style(
      'dim',
      `run this on the new machine; token ${data.token.id} is not shown again`,
      ctx.io.stderr
    );

    ctx.io.stderr.write(`${note}\n`);
    for (const line of data.command.split('\n')) {
      ctx.out.line(line);
    }
  });
};

/**
 * Registers `nodes add`: a token for a new machine and its join command.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} nodes - The `nodes` command
 * @returns {void}
 */
const registerAdd = (io, nodes) => {
  const add = nodes
    .command('add')
    .argument('[name]', "the new node's name (default: its short hostname)")
    .option(
      '--capabilities <list>',
      `what it does: ${NODE_CAPABILITIES.join(', ')} or none (default: agents)`,
      capabilityList
    )
    .option(
      '--ttl <duration>',
      "the token's expiry, such as 30d; the node stops working then (default: never)",
      parseDurationSec
    )
    .option(
      '--join-url <url>',
      'the address the machine reaches this primary at (default: instance.publicUrl)'
    )
    .description(
      'create a node token and print the command that joins a machine'
    );

  examples(add, [
    'vespiary nodes add gpu-box',
    'vespiary nodes add laptop --capabilities files --join-url https://vespiary.example.com',
  ]);

  bind(io, clientOptions(add), addNode);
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
  registerAdd(io, nodes);
  registerCapabilities(io, nodes);
  registerNodeTunnel(io, nodes);
  registerNodeFileCommands(io, nodes);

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
