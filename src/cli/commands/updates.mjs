import { InvalidArgumentError, Option } from 'commander';

import {
  advisoryCount,
  hasFixableAdvisories,
  pendingFixNote,
} from '#updates/advisories/view.mjs';
import {
  SYSTEM_NODE_TARGET,
  SYSTEM_PACKAGES_TARGET,
  SYSTEM_TOOLS,
} from '#updates/constants.mjs';
import { manualUpdateAction } from '#updates/system.mjs';
import { aheadOfRelease, unchecked } from '#updates/versions.mjs';

import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatTime } from '../format.mjs';
import {
  listed,
  printAdvisories,
  securityOnly,
  shownItems,
} from './updates-security.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, Column, CommandContext, Io } from '../types.d.ts' */

const NODE = 'node id (default: the node you talk to; see vespiary nodes ls)';

/** Agent CLI names that stand for their `agent:` target. */
const AGENT_SHORTHANDS = new Set(['claude', 'codex']);

/** System tool names that stand for their `system:` target. */
const SYSTEM_SHORTHANDS = new Set(SYSTEM_TOOLS.map(tool => tool.id));

/**
 * What to run for an item: the daemon's own update, or the command to run by
 * hand. The update names its node unless it is the one the CLI talks to, so
 * a line copied from another node's section updates that node.
 *
 * @param {any} row - The item
 * @param {{ id: string, self?: boolean }} node - The node it was found on
 * @returns {string} The action
 */
export const actionCell = (row, node) => {
  const pending = pendingFixNote(row);

  if (pending) {
    return pending;
  }

  if (
    row.state === 'current' &&
    !row.restartPending &&
    !hasFixableAdvisories(row)
  ) {
    return aheadOfRelease(row) ? (row.note ?? '') : '';
  }

  if (row.applicable) {
    const where = node.self ? '' : ` --node ${node.id}`;

    return `vespiary updates apply ${row.id}${where}`;
  }

  return manualUpdateAction(row);
};

/**
 * The columns of a node's items.
 *
 * @param {{ id: string, self?: boolean }} node - The node
 * @returns {Column[]} The columns
 */
const itemColumns = node => {
  /**
   * The action cell of an item on this node.
   *
   * @param {any} row - The item
   * @returns {string} The action
   */
  const action = row => actionCell(row, node);

  return [
    { key: 'id' },
    { key: 'installed' },
    { key: 'latest' },
    { key: 'state', get: stateCell },
    { key: 'security', get: advisoryCount },
    { key: 'install', label: 'how' },
    { key: 'action', get: action },
  ];
};

/**
 * The state of an item, with a Vespiary prerelease ahead of every release
 * shown as such rather than as current.
 *
 * @param {any} row - The item
 * @returns {string} The state
 */
const stateCell = row => (aheadOfRelease(row) ? 'pre-release' : row.state);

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
 * Prints a node's pending update and the outcome of its last one.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} node - A row of `GET /updates`
 * @returns {void}
 */
const printUpdateState = ({ out }, node) => {
  if (node.request) {
    const detail = node.request.detail ? `: ${node.request.detail}` : '';
    const state = node.request.cancelling ? 'cancelling' : node.request.state;
    const what = node.request.packages
      ? `system packages (${node.request.packages.map((/** @type {any} */ entry) => entry.name).join(', ')})`
      : `${node.request.target} ${node.request.version}`;

    out.info(`pending: ${what}, ${state}${detail}`);
  }

  const last = node.report?.last;

  if (!last) {
    return;
  }

  const text =
    last.target === SYSTEM_PACKAGES_TARGET
      ? `last update: system packages, ${last.note ?? 'no change'}`
      : `last update: ${last.target} ${last.from ?? '?'} -> ${last.to ?? '?'}`;

  if (last.ok) {
    out.success(text);
  } else {
    out.warn(`${text} failed: ${last.error ?? 'unknown error'}`);
  }
};

/**
 * Prints one node's report and its pending request: every component with
 * `all`, those with security advisories with `security`, else only those
 * with an update or an advisory a newer version fixes.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} node - A row of `GET /updates`
 * @param {{ all: boolean, security?: boolean }} [options] - Which components
 * to list
 * @returns {void}
 */
const printNode = (ctx, node, { all, security } = { all: true }) => {
  const { out } = ctx;
  const checked = node.report
    ? `checked ${formatTime(node.report.checkedAt)}`
    : 'not checked yet';

  out.line(
    `${node.name} (${node.id}${node.self ? ', this node' : ''}), ${checked}`
  );

  printUpdateState(ctx, node);

  /** @type {any[]} */
  const items = node.report?.items ?? [];

  const shown = shownItems(items, { all, security });

  let empty = 'run vespiary updates check';

  if (node.report) {
    empty = security ? 'no known security advisories' : 'nothing to update';
  }

  out.table(shown, itemColumns(node), { empty });
  printAdvisories(
    ctx,
    node,
    security ? shown : shown.filter(hasFixableAdvisories)
  );
  printSystem(ctx, node);
  out.line();
};

/**
 * Prints what the root helper could upgrade on a node, and how.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} node - A row of `GET /updates`
 * @returns {void}
 */
const printSystem = ({ out }, node) => {
  const system = node.report?.system;
  /** @type {any[]} */
  const packages = system?.packages ?? [];

  if (!system || packages.length === 0) {
    return;
  }

  const list = packages
    .map(entry => `${entry.name} ${entry.installed} -> ${entry.candidate}`)
    .join(', ');
  const where = node.self ? '' : ` --node ${node.id}`;

  out.line(`system packages: ${list}`);

  if (system.helper === 'installed') {
    out.line(
      `  apply: vespiary updates apply system${where} (needs an approval)`
    );
  } else if (system.helper !== 'unsupported') {
    out.line(
      '  the system update helper is not installed for this daemon: sudo vespiary install system-updates'
    );
  }
};

/**
 * Whether the root helper has something to upgrade on a node.
 *
 * @param {any} node - A row of `GET /updates`
 * @returns {boolean} True when it has
 */
export const hasSystemPackages = node =>
  (node.report?.system?.packages?.length ?? 0) > 0;

/**
 * The components no node could check, named with their node.
 *
 * @param {any[]} nodes - The rows of `GET /updates`
 * @returns {string[]} Such as `git on mac-mini`
 */
export const uncheckedNames = nodes =>
  nodes.flatMap(node =>
    (node.report?.items ?? [])
      .filter(unchecked)
      .map((/** @type {any} */ item) => `${item.id} on ${node.name}`)
  );

/**
 * What keeps a listing from calling the nodes up to date: components whose
 * latest version could not be told, and nodes not listed whose advisory
 * lookup failed (a listed node warns of its own).
 *
 * @param {any[]} nodes - The rows of `GET /updates`
 * @param {any[]} due - Those listed
 * @returns {string[]} The doubts, one sentence each
 */
const doubtsOf = (nodes, due) => {
  const unknown = uncheckedNames(nodes);
  const failed = nodes
    .filter(node => !due.includes(node) && node.report?.advisories?.error)
    .map(node => node.name);

  return [
    ...(unknown.length > 0
      ? [
          `could not check the latest version of ${unknown.join(', ')} (vespiary updates ls --all says why)`,
        ]
      : []),
    ...(failed.length > 0
      ? [
          `could not check security advisories on ${failed.join(', ')} (vespiary updates ls --security says why)`,
        ]
      : []),
  ];
};

/**
 * Prints the nodes with something to update, or that everything is up to
 * date and since when. A component whose latest version could not be told,
 * or a node whose advisories could not be checked, is named instead, since
 * it may need an update.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any[]} nodes - The rows of `GET /updates`
 * @returns {void}
 */
const printAvailable = (ctx, nodes) => {
  const due = nodes.filter(
    node =>
      !node.report ||
      node.request ||
      hasSystemPackages(node) ||
      node.report.items.some((/** @type {any} */ item) => listed(item))
  );
  const doubts = doubtsOf(nodes, due);

  for (const node of due) {
    printNode(ctx, node, { all: false });
  }

  if (due.length > 0) {
    for (const doubt of doubts) {
      ctx.out.warn(doubt);
    }

    return;
  }

  const checked = formatTime(
    Math.min(...nodes.map(node => node.report.checkedAt))
  );

  if (doubts.length > 0) {
    ctx.out.warn(
      `nothing to update (checked ${checked}), but ${doubts.join('; ')}`
    );

    return;
  }

  ctx.out.success(
    `everything is up to date (checked ${checked}); vespiary updates ls --all lists every version`
  );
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
    const client = await ctx.client();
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
    const client = await ctx.client();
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

  const client = await ctx.client();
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
      'agent:claude, agent:codex (or claude, codex), system for the system packages, or node'
    )
    .option('--node <id>', NODE)
    .option('--version <version>', 'an exact version (default: the latest)')
    .option(
      '--after-drain',
      'drain the node and wait for jobs that use the CLI instead of refusing'
    )
    .description(
      'update an agent CLI on a node, or its system packages or Node.js once approved'
    );

  bind(io, clientOptions(apply, { yes: true }), applyTarget);

  const cancel = updates
    .command('cancel')
    .option('--node <id>', NODE)
    .description('cancel a pending update that has not started installing');

  bind(io, clientOptions(cancel), async ctx => {
    const client = await ctx.client();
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

  registerReading(io, updates);
  registerChanges(io, updates);
};
