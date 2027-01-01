import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';

import {
  KV_NODE_LIMITS,
  limitsProblem,
  nodeLimitsSchema,
} from '#config/node-limits.mjs';

import { unitBounds } from './controls.mjs';
import { memoryBytes } from './limits.mjs';

/** @import { Logger } from 'pino' */
/** @import { NodeLimits } from '#config/node-limits.mjs' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/** @typedef {Awaited<ReturnType<typeof unitBounds>>} Unit */
/** @typedef {() => Promise<Unit>} ReadUnit */
/** @typedef {Pick<ModuleContext, 'services' | 'nodeId' | 'config'>} NodeContext */

/** How long what systemd said of the unit counts: only root changes it. */
const UNIT_FOR_MS = 60_000;

const UNREADABLE =
  'This version cannot read the values set in the dashboard. Update the node.';

/** @type {WeakMap<object, { until: number, unit: Unit }>} */
const units = new WeakMap();

/**
 * @param {NodeContext} ctx - The node
 * @returns {boolean} Whether its jobs run in the units root installed
 */
const isIsolated = ({ config }) => Boolean(config.executor?.agentUser);

/**
 * What the installed unit bounds a job to, read once a minute.
 *
 * @param {NodeContext} ctx - The node
 * @param {ReadUnit} read - Asks systemd
 * @returns {Promise<Unit>} Null without installed units, or when not told
 */
const boundsOf = async (ctx, read) => {
  if (!isIsolated(ctx)) {
    return null;
  }

  const known = units.get(ctx.config);

  if (known && known.until > Date.now()) {
    return known.unit;
  }

  const unit = await read().catch(() => null);
  units.set(ctx.config, { until: Date.now() + UNIT_FOR_MS, unit });

  return unit;
};

/**
 * What the dashboard set for a node, as the store holds it.
 *
 * @param {Services} services - The store's services
 * @param {string} nodeId - The node
 * @returns {Promise<NodeLimits>} The values, empty when none are set
 */
export const storedLimits = async ({ kv }, nodeId) => {
  const stored = await kv.get(KV_NODE_LIMITS, nodeId);

  return nodeLimitsSchema.safeParse(stored).data ?? {};
};

/**
 * The dashboard's values this node runs with. It checks them again against its
 * own machine, and runs with none of them when it refuses one.
 *
 * @param {Pick<NodeContext, 'services' | 'nodeId'>} ctx - This node
 * @returns {Promise<{ set: NodeLimits, problem: string | null }>} The values,
 * or why it takes none
 */
export const ownLimits = async ({ services, nodeId }) => {
  const stored = await services.kv.get(KV_NODE_LIMITS, nodeId);

  if (stored === undefined) {
    return { set: {}, problem: null };
  }

  const { data } = nodeLimitsSchema.safeParse(stored);
  const problem = data
    ? limitsProblem(data, { memory: os.totalmem(), cpus: os.cpus().length })
    : UNREADABLE;

  return data && !problem ? { set: data, problem } : { set: {}, problem };
};

/**
 * Keeps the dashboard's values that came with the primary's answer, where they
 * outlast a restart. An older primary sends none, which clears them. A failure
 * is logged and leaves the heartbeat to go on: the next answer brings them.
 *
 * @param {Pick<NodeContext, 'services' | 'nodeId'>} ctx - The satellite
 * @param {unknown} answer - The values in the primary's answer, if any
 * @param {Logger} [log] - Where a failure goes
 * @returns {Promise<void>}
 */
export const followLimits = async ({ services, nodeId }, answer, log) => {
  const next = answer && Object.keys(answer).length > 0 ? answer : undefined;

  try {
    const known = await services.kv.get(KV_NODE_LIMITS, nodeId);

    // Every heartbeat brings them, so only a change is written.
    if (isDeepStrictEqual(known, next)) {
      return;
    }

    if (next === undefined) {
      await services.kv.delete(KV_NODE_LIMITS, nodeId);
    } else {
      await services.kv.set(KV_NODE_LIMITS, nodeId, next);
    }
  } catch (error) {
    log?.warn({ err: error }, "could not keep the dashboard's node limits");
  }
};

/**
 * @param {string | null | undefined} quota - A processor quota, such as `150%`
 * @returns {number} Its cores, NaN without one
 */
const quotaCores = quota => Number.parseFloat(quota ?? '') / 100;

/**
 * The cores a job gets when the dashboard sets them: at most what the unit
 * allows. The node's own maximum rises with them, or it would hold them down.
 *
 * @param {number} cores - The dashboard's number
 * @param {Settings['executor']['limits']} limits - The node's own
 * @param {Unit} unit - The unit's bounds, null without one
 * @returns {Partial<Settings['executor']['limits']>} The processor settings
 */
const coreLimits = (cores, { cpuQuota }, unit) => {
  const each = Math.min(cores, quotaCores(unit?.cpuQuota) || cores);

  return {
    cpuCores: each,
    ...(each > quotaCores(cpuQuota) && {
      cpuQuota: `${Math.round(each * 100)}%`,
    }),
  };
};

/**
 * Holds the dashboard's job limits under what the installed unit allows.
 *
 * @param {NodeLimits} set - The dashboard's values
 * @param {Settings['executor']['limits']} limits - The node's own
 * @param {Unit} unit - The unit's bounds, null without one
 * @returns {Settings['executor']['limits']} The job limits in force
 */
const jobLimits = ({ memoryMax, cores, tasksMax }, limits, unit) => {
  const above =
    memoryMax && unit?.memoryMax && memoryBytes(memoryMax) > unit.memoryMax;

  return {
    ...limits,
    ...(memoryMax && {
      memoryMax: above ? String(unit.memoryMax) : memoryMax,
    }),
    ...(cores && coreLimits(cores, limits, unit)),
    ...(tasksMax && { tasksMax }),
  };
};

/**
 * The memory pool and job settings this node schedules and launches with: its
 * own, under what the dashboard set for it.
 *
 * @param {NodeContext} ctx - This node
 * @param {ReadUnit} [readUnit] - Asks systemd for the installed unit
 * @returns {Promise<{ memory: Settings['swarm']['memory'], limits:
 * Settings['executor']['limits'], launcher: Settings['executor']['launcher'] }>}
 * The settings in force
 */
export const limitsInForce = async (ctx, readUnit = unitBounds) => {
  const { set } = await ownLimits(ctx);
  const { memory } = await ctx.services.settings.get('swarm');
  const { limits, launcher } = await ctx.services.settings.get('executor');
  const { maxTotal, reserveForHost, loadPerCpu } = set;
  // Only these can be above what the unit allows.
  let unit = null;

  if (set.memoryMax || set.cores) {
    unit = await boundsOf(ctx, readUnit);
  }

  // The installed unit's task limit holds, whatever is set.
  const settable = isIsolated(ctx) ? { ...set, tasksMax: undefined } : set;

  return {
    memory: {
      ...memory,
      ...(maxTotal && { maxTotal }),
      ...(reserveForHost && { reserveForHost }),
      ...(loadPerCpu && { loadPerCpu }),
    },
    limits: jobLimits(settable, limits, unit),
    launcher,
  };
};

/**
 * The values a node has without the dashboard: its config.yaml and settings.
 *
 * @param {NodeContext} ctx - This node
 * @returns {Promise<Record<keyof NodeLimits, string | number | null>>} Them
 */
const ownValues = async ctx => {
  const swarm = await ctx.services.settings.get('swarm');
  const { limits } = await ctx.services.settings.get('executor');
  return {
    jobs: ctx.config.cluster.capacity ?? swarm.maxConcurrentJobs,
    maxTotal: swarm.memory.maxTotal,
    reserveForHost: swarm.memory.reserveForHost,
    loadPerCpu: swarm.memory.loadPerCpu,
    memoryMax: limits.memoryMax,
    cores: limits.cpuCores ?? (quotaCores(limits.cpuQuota) || null),
    tasksMax: limits.tasksMax,
  };
};

/**
 * The dashboard's values that the installed unit holds lower, or does not
 * let apply at all.
 *
 * @param {NodeLimits} set - The dashboard's values
 * @param {Unit} unit - The unit's bounds, null without one
 * @returns {string[]} Their names
 */
const aboveUnit = ({ memoryMax, cores, tasksMax }, unit) => [
  ...(memoryMax && unit?.memoryMax && memoryBytes(memoryMax) > unit.memoryMax
    ? ['memoryMax']
    : []),
  ...(cores && cores > quotaCores(unit?.cpuQuota) ? ['cores'] : []),
  ...(tasksMax && unit?.tasksMax && tasksMax > unit.tasksMax
    ? ['tasksMax']
    : []),
];

/**
 * What a node says of its limits with each reading: its own values, those of
 * the dashboard it runs with, what holds now, and what only root can change.
 * A node that says nothing of this is too old to take any.
 *
 * @param {NodeContext} ctx - This node
 * @param {ReadUnit} [readUnit] - Asks systemd for the installed unit
 * @returns {Promise<Record<string, unknown>>} The report
 */
export const limitsReport = async (ctx, readUnit = unitBounds) => {
  const { set, problem } = await ownLimits(ctx);
  const own = await ownValues(ctx);
  const unit = await boundsOf(ctx, readUnit);
  const { memory, limits } = await limitsInForce(ctx, readUnit);
  const isolated = isIsolated(ctx);

  return {
    own,
    applied: set,
    inForce: {
      jobs: set.jobs ?? own.jobs,
      maxTotal: memory.maxTotal,
      reserveForHost: memory.reserveForHost,
      loadPerCpu: memory.loadPerCpu,
      memoryMax: limits.memoryMax,
      cores: set.cores ? limits.cpuCores : own.cores,
      tasksMax: unit?.tasksMax ?? limits.tasksMax,
    },
    above: aboveUnit(set, unit),
    isolated,
    unit,
    problem,
  };
};
