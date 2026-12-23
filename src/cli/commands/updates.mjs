import { InvalidArgumentError, Option } from 'commander';

import {
  SYSTEM_NODE_TARGET,
  SYSTEM_PACKAGES_TARGET,
  SYSTEM_TOOLS,
} from '#updates/constants.mjs';

import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { escapeLines } from '../format.mjs';
import { installationTarget } from '../install-reviews.mjs';
import { printNode, printAvailable } from './updates-list.mjs';
import { securityOnly } from './updates-security.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, CommandContext, Io } from '../types.d.ts' */
export { hasSystemPackages, uncheckedNames } from './updates-list.mjs';
export { actionCell } from './updates-items.mjs';

const NODE = 'node id (default: the node you talk to; see vespiary nodes ls)';

/** Agent CLI names that stand for their `agent:` target. */
const AGENT_SHORTHANDS = new Set(['claude', 'codex']);

/** System tool names that stand for their `system:` target. */
const SYSTEM_SHORTHANDS = new Set(SYSTEM_TOOLS.map(tool => tool.id));

/**
 * The full id of a target: `claude` means `agent:claude`, `system` the
 * system packages and `git` `system:git`, so a bare tool name gets the API's
 * "run this command" answer rather than a validation error.
 *
 * @param {string} target - What the user typed
 * @returns {string} The target id
 */
const targetId = target => {
  if (target === 'system') {
    return SYSTEM_PACKAGES_TARGET;
  }

  if (AGENT_SHORTHANDS.has(target)) {
    return `agent:${target}`;
  }

  return SYSTEM_SHORTHANDS.has(target) ? `system:${target}` : target;
};

/**
 * The nodes of `GET /updates`, or the one asked for.
 *
 * @param {Client} client - The daemon
 * @param {string | undefined} nodeId - The node, if one was asked for
 * @returns {Promise<any[]>} The nodes
 */
const loadNodes = async (client, nodeId) => {
  const body = await client.get('/updates');
  const nodes = nodeId
    ? body.nodes.filter((/** @type {any} */ node) => node.id === nodeId)
    : body.nodes;

  if (nodeId && nodes.length === 0) {
    throw new InvalidArgumentError(`no node ${nodeId}`);
  }

  return nodes;
};

/**
 * Registers `updates ls` and `updates check`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} updates - The `updates` command
 * @returns {void}
 */
const registerReading = (io, updates) => {
  const ls = updates
    .command('ls')
    .alias('list')
    .option('--node <id>', NODE)
    .option('--all', 'every component with its version, not only updates')
    .addOption(
      new Option(
        '--security',
        'only components with known security advisories, each one listed (--json too)'
      ).conflicts('all')
    )
    .description('the updates and security advisories on every node');

  bind(io, clientOptions(ls), async ctx => {
    const { client } = await installationTarget(ctx);
    const loaded = await loadNodes(client, ctx.opts.node);
    const nodes = ctx.opts.security ? loaded.map(securityOnly) : loaded;

    ctx.out.result({ nodes }, data => {
      if (ctx.opts.security) {
        for (const node of data.nodes) {
          printNode(ctx, node, { all: false, security: true });
        }

        return;
      }

      if (!ctx.opts.all) {
        printAvailable(ctx, data.nodes);

        return;
      }

      for (const node of data.nodes) {
        printNode(ctx, node);
      }
    });
  });

  const check = updates
    .command('check')
    .option('--node <id>', NODE)
    .description(
      'look the latest versions up now (another node checks on its next round)'
    );

  bind(io, clientOptions(check), async ctx => {
    const { client } = await installationTarget(ctx);
    const body = await client.post('/updates/check', {
      node: ctx.opts.node,
    });

    if (body.queued) {
      ctx.out.result(body, () =>
        ctx.out.success(`${ctx.opts.node} checks on its next round`)
      );

      return;
    }

    const nodes = await loadNodes(client, body.report.nodeId);

    ctx.out.result(body, () => printNode(ctx, nodes[0]));
  });
};

/**
 * What the CLI asks before an update: the system packages and Node.js wait
 * for an approval first, and every update drains the node.
 *
 * @param {string} id - The target
 * @param {string} where - ` on <node>`, or nothing
 * @returns {string} The question
 */
const confirmText = (id, where) => {
  if (id === 'vespiary') {
    return where
      ? `Update Vespiary${where}?`
      : 'Update Vespiary on the primary and then its satellites, draining and restarting each in turn?';
  }
  if (id === SYSTEM_PACKAGES_TARGET) {
    return `Upgrade the system packages${where}? Once approved, the node stops taking jobs until it is done.`;
  }

  if (id === SYSTEM_NODE_TARGET) {
    return `Update Node.js${where}? Once approved, the node stops taking jobs until it is done; the daemon runs the new Node.js after a restart.`;
  }

  return `Update ${id}${where}? The node stops taking jobs until it is done.`;
};

/**
 * Asks for an update of a target on a node, after the user confirms.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} target - What the user typed
 * @returns {Promise<void>}
 */
const applyTarget = async (ctx, target) => {
  const id = targetId(target);
  const where = ctx.opts.node ? ` on ${ctx.opts.node}` : '';

  await ctx.confirm(confirmText(id, where));

  const { client } = await installationTarget(ctx);
  if (id === 'vespiary') {
    const plan = await client.post('/updates/cluster', {
      action: 'start',
      node: ctx.opts.node,
      version: ctx.opts.version,
    });
    ctx.out.result(plan, data => ctx.out.line(JSON.stringify(data, null, 2)));
    return;
  }
  const body = await client.post('/updates/apply', {
    node: ctx.opts.node,
    target: id,
    version: ctx.opts.version,
    mode: ctx.opts.afterDrain ? 'after-drain' : 'now',
    confirm: id,
  });

  ctx.out.result(body, data => {
    const approval = data.request.approval;

    const what =
      data.request.target === SYSTEM_PACKAGES_TARGET
        ? 'system packages'
        : `${data.request.target} ${data.request.version}`;

    ctx.out.success(
      approval
        ? `${what} requested; approve ${approval.ref} (vespiary approvals approve ${approval.ref}), then follow it with vespiary updates ls`
        : `${what} requested; follow it with vespiary updates ls`
    );
  });
};

/**
 * Registers `updates apply` and `updates cancel`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} updates - The `updates` command
 * @returns {void}
 */
const registerChanges = (io, updates) => {
  const apply = updates
    .command('apply')
    .argument(
      '<target>',
      'vespiary, agent:claude, agent:codex (or claude, codex), system for the system packages, or node'
    )
    .option('--node <id>', NODE)
    .option('--version <version>', 'an exact version (default: the latest)')
    .option(
      '--after-drain',
      'drain the node and wait for jobs that use the CLI instead of refusing'
    )
    .description(
      'roll out Vespiary, update an agent CLI or request a system upgrade'
    );

  bind(io, clientOptions(apply, { yes: true }), applyTarget);

  const cancel = updates
    .command('cancel')
    .option('--node <id>', NODE)
    .description('cancel a pending update that has not started installing');

  bind(io, clientOptions(cancel), async ctx => {
    const { client } = await installationTarget(ctx);
    const nodes = await loadNodes(client, ctx.opts.node);
    const node = ctx.opts.node
      ? nodes[0]
      : nodes.find((/** @type {any} */ row) => row.self);

    const body = await client.delete(
      `/updates/requests/${enc(node?.id ?? '')}`
    );

    // Another node's request is only marked: it closes once that node lets
    // go of it, or reports the install it had already started.
    if (body?.cancelling) {
      ctx.out.result(
        { node: node?.id, cancelled: false, cancelling: true },
        () =>
          ctx.out.success(
            `asked ${node?.name} to cancel; it stays drained until it confirms (vespiary updates ls)`
          )
      );

      return;
    }

    ctx.out.result({ node: node?.id, cancelled: true }, () =>
      ctx.out.success(`cancelled the update on ${node?.name}`)
    );
  });
};

/**
 * Read the same upstream Markdown as the dashboard, escaping terminal controls.
 * @param {CommandContext} ctx - Command output and API client
 * @param {string} component - Release feed
 */
const showReleases = async (ctx, component) => {
  const { client } = await installationTarget(ctx);
  const body = await client.get(`/updates/releases/${enc(component)}`);
  ctx.out.result(body, data => {
    if (!data.releases.length) {
      ctx.out.info('No release notes available.');
    }
    for (const row of data.releases) {
      ctx.out.line(escapeLines(`${row.version}  ${row.url}\n${row.notes}\n`));
    }
  });
};

/**
 * Registers `vespiary updates`: versions of the agent CLIs, system tools and
 * Vespiary on every node, and agent CLI updates.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerUpdatesCommands = (io, program) => {
  const updates = program
    .command('updates')
    .description('agent CLI, system and Vespiary versions, and updates');

  const cluster = updates
    .command('cluster')
    .description('manage the rolling Vespiary update on the primary')
    .argument('<action>', 'status, preview, start, pause, resume or cancel')
    .option('--node <id>', NODE);
  bind(io, clientOptions(cluster), async (ctx, action) => {
    const { client } = await installationTarget(ctx);
    const plan = await client.post('/updates/cluster', {
      action,
      node: ctx.opts.node,
    });
    ctx.out.result(plan, data => ctx.out.line(JSON.stringify(data, null, 2)));
  });
  registerReading(io, updates);
  const releases = updates
    .command('releases')
    .argument('<component>', 'vespiary, claude or codex')
    .description('show recent public release notes');
  bind(io, clientOptions(releases), showReleases);
  registerChanges(io, updates);
};
