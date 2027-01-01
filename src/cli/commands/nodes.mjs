import { Option } from 'commander';

import { JOIN_CODES_FEATURE } from '#cluster/constants.mjs';
import { forwardUrl } from '#cluster/forward-state.mjs';
import { NODE_CAPABILITIES } from '#config/constants.mjs';
import { conflict, hasErrorCode } from '#core/errors.mjs';
import { jobCapacityText } from '#executor/capacity.mjs';

import { capabilityList, enc, examples } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatTime } from '../format.mjs';
import { isOnlyHere } from '../node-forward.mjs';
import {
  GIT_LOGIN_WARNING,
  nodeSetupScript,
  setupOptions,
  setupUrl,
} from '../node-setup.mjs';
import { parseDurationSec } from '../values.mjs';
import { registerNodeFileCommands } from './node-files.mjs';
import { registerNodeLabels } from './node-labels.mjs';
import { registerNodeLimits } from './node-limits.mjs';
import { createJoinCode, provisionNode } from './node-provision.mjs';
import { registerNodeTunnel } from './node-tunnel.mjs';
import { registerSamples } from './samples.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, Column, CommandContext, Io, Output } from '../types.d.ts' */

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
 * without one. When the tunnel is down because the primary's SSH connection to
 * the node is, or is not up yet, it says that.
 *
 * @param {any} row - The node
 * @returns {string} `connected (12 ms)`, `reconnecting`, `down`,
 * `SSH connection down`, `connecting` or empty
 */
const tunnelCell = row => {
  const { tunnel, forward } = row;

  if (!tunnel) {
    return '';
  }

  if (!tunnel.connected && forward && forward.state !== 'connected') {
    return forward.error ? 'SSH connection down' : 'connecting';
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

/**
 * The version column, which says when a node runs other code than the daemon
 * asked: versions alone can be the same.
 *
 * @param {any} row - The node
 * @returns {string} Such as `0.2.0 (other build)`
 */
const versionCell = row =>
  row.sameBuild === false ? `${row.version} (other build)` : row.version;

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
  { key: 'version', get: versionCell },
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

  registerSamples(
    io,
    nodes.command('samples').argument('<id>', NODE_ID),
    '/nodes',
    "a node's CPU, memory and data disk over time"
  );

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

/** @type {Column[]} */
const COPIED_COLUMNS = [
  { key: 'project' },
  { key: 'title' },
  { key: 'state' },
  { key: 'priority', align: 'right' },
  { key: 'here', label: 'on this node' },
];

/**
 * What a satellite keeps of its primary, as lines and a table.
 *
 * @param {Output} out - The output layer
 * @param {any} view - `GET /cluster/primary-view`
 */
const printPrimary = (out, view) => {
  const { copy } = view;
  out.pairs([
    ['primary', view.primary],
    [view.stale ? 'silent since' : 'as of', formatTime(view.answeredAt)],
    ...(copy?.cut
      ? [/** @type {[string, string]} */ (['left out', 'some jobs'])]
      : []),
  ]);

  if (!copy) {
    return;
  }

  const names = new Map(
    copy.projects.map((/** @type {any} */ p) => [p.id, p.name])
  );
  out.table(
    copy.jobs.map((/** @type {any} */ job) => ({
      project: names.get(job.projectId),
      title: job.title ?? `(${job.kind} job, title not sent)`,
      state: job.state,
      priority: job.priority,
      here: job.here ? 'yes' : 'no',
    })),
    COPIED_COLUMNS
  );
};

/**
 * Registers `nodes primary`, for a satellite.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} nodes - The `nodes` command
 * @returns {void}
 */
const registerPrimary = (io, nodes) => {
  const command = nodes
    .command('primary')
    .description(
      'on a satellite: the projects and jobs its primary last sent it, also while it is away'
    );

  bind(io, clientOptions(command), async ctx => {
    const client = await ctx.client();
    const view = await client.get('/cluster/primary-view');

    ctx.out.result(view, data => printPrimary(ctx.out, data));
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
 * The primary a setup script joins. Clouds keep the script, so an older
 * primary, whose token would stay the node's own, is refused.
 *
 * @param {Client} client - The primary
 * @returns {Promise<any>} Its info
 */
const setupPrimary = async client => {
  const primary = await client.get('/cluster/info');

  if (!primary.features?.includes(JOIN_CODES_FEATURE)) {
    throw conflict(
      'a script of this primary would hold a token that never ends: update the primary first'
    );
  }

  return primary;
};

/**
 * Creates a join code and prints the command that joins the new machine, or
 * with `--script` the script that sets it up, once: that on stdout, notes on
 * stderr.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} [name] - The new node's name
 * @returns {Promise<void>}
 */
const addNode = async (ctx, name) => {
  const { opts } = ctx;

  // Before a code is made. An address from the settings is in its answer.
  if (opts.script && opts.joinUrl) {
    setupUrl(opts.joinUrl);
  }

  const client = await ctx.client();
  const target = opts.script ? setupPrimary(client) : null;
  const primary = await target;
  const created = await createJoinCode(ctx, name);

  if (primary) {
    const waits = !opts.joinUrl && isOnlyHere(created.url);

    if (waits) {
      created.warnings = [
        `a new machine cannot join at ${created.url}, so the script sets it up and then waits. Finish with: vespiary nodes add ${name ?? '<name>'} --ssh <user>@<address>`,
      ];
    }

    created.warnings.push(GIT_LOGIN_WARNING);
    created.script = await nodeSetupScript({
      url: waits ? forwardUrl() : setupUrl(created.url),
      code: created.token.token,
      version: primary.version,
      options: setupOptions(name, opts.capabilities),
    });
  }

  ctx.out.result(created, data => {
    for (const warning of data.warnings) {
      ctx.out.warn(warning);
    }

    // An older primary gives a token that has no end.
    const end = data.token.expiresAt
      ? ` (ends ${formatTime(data.token.expiresAt)})`
      : '';
    const where = primary
      ? 'run this once, as root, on one new Ubuntu 24.04 machine'
      : 'run this on one new machine';
    const note = ctx.out.style(
      'dim',
      `${where}${end}; token ${data.token.id} is not shown again`,
      ctx.io.stderr
    );

    ctx.io.stderr.write(`${note}\n`);
    for (const line of (data.script ?? data.command).split('\n')) {
      ctx.out.line(line);
    }
  });
};

/**
 * Registers `nodes add`: a join code for a new machine and its command, or
 * the machine set up over SSH.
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
      'how long the node works once it joined, such as 30d (default: for good)',
      parseDurationSec
    )
    .option(
      '--join-url <url>',
      'the address the machine reaches this primary at (default: instance.publicUrl)'
    )
    .option(
      '--script',
      'print a script that sets up a new Ubuntu 24.04 machine and joins it, such as a cloud VM on its first boot'
    )
    .addOption(
      new Option(
        '--ssh <host>',
        'set this Linux machine up over your own ssh instead, or update it when it is a node already'
      ).conflicts('script')
    )
    .description(
      'add a machine: print the command that joins it, which stops after 24 hours, or set it up with --ssh'
    );

  examples(add, [
    'vespiary nodes add gpu-box',
    'vespiary nodes add gpu-box --ssh me@gpu-box',
    'vespiary nodes add laptop --capabilities files --join-url https://vespiary.example.com',
    'vespiary nodes add cloud-1 --script > cloud-1.sh',
  ]);

  bind(io, clientOptions(add), (ctx, name) =>
    ctx.opts.ssh ? provisionNode(ctx, name) : addNode(ctx, name)
  );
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
  registerNodeLabels(io, nodes);
  registerNodeLimits(io, nodes);
  registerNodeTunnel(io, nodes);
  registerPrimary(io, nodes);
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
    .description('remove a node and end its token');

  bind(io, clientOptions(rm, { yes: true }), async (ctx, id) => {
    await ctx.confirm(
      `Remove node ${id}? A satellite's token ends with it, so it needs a new one to join again.`
    );

    const client = await ctx.client();

    await client.delete(`/nodes/${enc(id)}`);
    ctx.out.result({ id, deleted: true }, () =>
      ctx.out.success(
        `removed ${id}; provider sign-ins on that machine stay there`
      )
    );
  });
};
