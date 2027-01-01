import { z } from 'zod';

import { hasErrorCode } from '#core/errors.mjs';
import { dashboardJobs, runsAgents } from '#services/nodes.mjs';

import { ownLimits } from './node-limits.mjs';

/** @import { NodeInfo } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { JobCapacity } from './types.d.ts' */

const count = z.number().int().min(0).max(1000);

/**
 * A node's job limit as a satellite reports it in its heartbeat's stats: the
 * primary cannot read a satellite's own settings any other way. Not strict,
 * so a newer satellite's extra fields still read here.
 */
const jobCapacitySchema = z.object({
  limit: count.nullable(),
  source: z.enum(['capabilities', 'dashboard', 'node', 'settings']),
  node: count.nullable(),
  settings: count.nullable(),
  dashboard: count.optional(),
  runnerSlots: count,
});

/**
 * How many jobs a node runs at once, and where the number comes from: none
 * without the `agents` capability, else what the dashboard set for this node,
 * else its own `cluster.capacity` when its config sets one, else
 * `swarm.maxConcurrentJobs` of the settings it reads, less the runner slots
 * running on it, which share its capacity.
 *
 * @param {object} input - What decides it
 * @param {boolean} input.agents - The node has the `agents` capability
 * @param {number | null} input.node - `cluster.capacity` from its config
 * @param {number | null} input.settings - `swarm.maxConcurrentJobs` of the
 * settings it reads, or null when unknown here
 * @param {number} [input.runnerSlots] - Runner slots running on it
 * @param {number} [input.dashboard] - What the dashboard set for this node
 * @returns {JobCapacity} The limit and where it comes from
 */
export const jobCapacity = ({
  agents,
  node,
  settings,
  runnerSlots = 0,
  dashboard,
}) => {
  const set = dashboard === undefined ? {} : { dashboard };
  const parts = { node, settings, runnerSlots, ...set };

  if (!agents) {
    return { limit: 0, source: 'capabilities', ...parts };
  }

  const total = dashboard ?? node ?? settings;
  const own = node === null ? 'settings' : 'node';

  return {
    limit: total === null ? null : Math.max(total - runnerSlots, 0),
    source: dashboard === undefined ? own : 'dashboard',
    ...parts,
  };
};

/**
 * How many jobs a node runs at once before runner slots take theirs, as the
 * login rule counts it: 0 without `agents`, null when unknown.
 *
 * @param {JobCapacity} capacity - The node's capacity
 * @returns {number | null} The dashboard's number for the node, else
 * `cluster.capacity`, else `swarm.maxConcurrentJobs`
 */
export const jobTotal = capacity =>
  capacity.source === 'capabilities'
    ? 0
    : (capacity.dashboard ?? capacity.node ?? capacity.settings);

/**
 * Whether this node's row says it runs agents. A node not registered yet
 * (the executor can start first) is taken to, as every node did before
 * capabilities existed.
 *
 * @param {Pick<ModuleContext, 'services' | 'nodeId'>} ctx - The services and
 * this node
 * @returns {Promise<boolean>} False when an admin switched `agents` off
 */
const agentsEnabled = async ctx => {
  try {
    const node = await ctx.services.nodes.get(ctx.nodeId);

    return runsAgents(node);
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return true;
    }

    throw error;
  }
};

/**
 * This node's job limit, as its executor leases by it.
 *
 * @param {Pick<ModuleContext, 'services' | 'nodeId' | 'config'>} ctx - The
 * services, this node and its config
 * @returns {Promise<JobCapacity>} The limit and where it comes from
 */
export const ownJobCapacity = async ctx => {
  const agents = await agentsEnabled(ctx);
  const swarm = await ctx.services.settings.get('swarm');
  const runnerSlots = await ctx.services.runners.slotsInUse(ctx.nodeId);
  const { set } = await ownLimits(ctx);

  return jobCapacity({
    agents,
    node: ctx.config.cluster.capacity,
    settings: swarm.maxConcurrentJobs,
    runnerSlots,
    dashboard: set.jobs,
  });
};

/**
 * Another node's job limit as this one can tell it. Its row's capabilities
 * come first: an admin who switches `agents` off does so here, before the
 * satellite's next report says so. Nodes that share this store read its
 * settings; a satellite reads its own, so its report counts, and without one
 * (an older satellite) only its `cluster.capacity` is known.
 *
 * @param {NodeInfo} node - The node's row
 * @param {object} known - What this node knows
 * @param {number | null} known.settings - `swarm.maxConcurrentJobs` here, or
 * null when the node does not read these settings
 * @param {number} known.runnerSlots - Runner slots this store has running on
 * the node
 * @returns {JobCapacity} The limit and where it comes from
 */
export const viewedJobCapacity = (node, known) => {
  if (runsAgents(node) && known.settings === null) {
    const reported = jobCapacitySchema.safeParse(node.stats?.jobCapacity);

    if (reported.success) {
      return reported.data;
    }
  }

  return jobCapacity({
    agents: runsAgents(node),
    node: node.capacity,
    settings: known.settings,
    runnerSlots: known.runnerSlots,
    dashboard: dashboardJobs(node),
  });
};

/**
 * The runner slots part of a capacity's source, when slots take any.
 *
 * @param {JobCapacity} capacity - The capacity
 * @param {number | null} total - The number the slots come off
 * @returns {string} ` 2, less 1 runner slot`, or nothing
 */
const lessSlots = (capacity, total) => {
  if (capacity.runnerSlots === 0) {
    return '';
  }

  const plural = capacity.runnerSlots === 1 ? '' : 's';

  return ` ${total}, less ${capacity.runnerSlots} runner slot${plural}`;
};

/**
 * Where a node's job limit comes from, in words the CLI, MCP and doctor
 * share: the setting to change.
 *
 * @param {JobCapacity} capacity - The capacity
 * @returns {string} Such as `cluster.capacity` or `swarm.maxConcurrentJobs 3,
 * less 1 runner slot`
 */
const jobCapacitySource = capacity => {
  if (capacity.source === 'capabilities') {
    return 'no agents capability';
  }

  if (capacity.source === 'dashboard') {
    return `set in the dashboard${lessSlots(capacity, capacity.dashboard ?? null)}`;
  }

  return capacity.source === 'node'
    ? `cluster.capacity${lessSlots(capacity, capacity.node)}`
    : `swarm.maxConcurrentJobs${lessSlots(capacity, capacity.settings)}`;
};

/**
 * A node's job limit and its source, as the CLI and MCP show it. The
 * dashboard says it in words (`jobLimitText` in `web/js/lib/node-stats.mjs`).
 *
 * @param {JobCapacity} capacity - The capacity
 * @returns {string} Such as `2 (cluster.capacity)`, `0 (swarm.maxConcurrentJobs,
 * paused)`, or `? (its own swarm.maxConcurrentJobs)` when the limit is unknown
 * here
 */
export const jobCapacityText = capacity => {
  if (capacity.limit === null) {
    return '? (its own swarm.maxConcurrentJobs)';
  }

  const paused =
    (capacity.source === 'settings' && capacity.settings === 0) ||
    (capacity.source === 'dashboard' && capacity.dashboard === 0)
      ? ', paused'
      : '';

  return `${capacity.limit} (${jobCapacitySource(capacity)}${paused})`;
};
