import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { ownBuild } from '#core/build.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { NAME_NOT_GIVEN, sameNodeName } from '#core/node-name.mjs';
import { VERSION } from '#core/version.mjs';
import { ownJobCapacity } from '#executor/capacity.mjs';
import { cloneProblemOf } from '#executor/clone-holds.mjs';
import { diskProblemOf } from '#executor/disk-room.mjs';
import { sandboxProblemOf } from '#executor/jail-health.mjs';
import { startProblemOf } from '#executor/launch-breaker.mjs';
import { followLimits } from '#executor/node-limits.mjs';
import { agentStats } from '#providers/agent-report.mjs';

import {
  HEARTBEAT_MS,
  LABELS_KEPT,
  MAX_BACKOFF_STEPS,
  NODE_NAME_FEATURE,
  RETRY_MAX_MS,
  RETRY_MIN_MS,
  TUNNEL_OPS_FEATURE,
  WARN_EVERY_FAILURES,
} from './constants.mjs';
import {
  followAccounts,
  forgetRemoved,
  loginStats,
} from './follow-accounts.mjs';
import { dropRefusedCopy, expireCopy, followCopy } from './follow-copy.mjs';
import { followRules } from './follow-rules.mjs';
import { longestWait } from './forward-port.mjs';
import { createNodeOps } from './node-ops.mjs';
import { noteRules, rulesState } from './primary-rules.mjs';
import { tunnelTimings } from './tunnel/settings.mjs';

/** @import { Logger } from 'pino' */
/** @import { JobCapacity } from '#executor/types.d.ts' */
/** @import { NodeCapability, NodeInfo } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   ClientTimings,
 *   RemoteQueueClient,
 *   SatelliteOptions,
 * } from './types.d.ts'
 */

/** Codes with which the primary says it does not know this node (anymore). */
const FORGOTTEN = new Set(['E_NOT_FOUND', 'E_FORBIDDEN']);

/**
 * Registers this node on the primary and takes the name it gets there, which
 * differs from the configured one when that means another node.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RemoteQueueClient} client - The primary's client
 * @param {Logger} log - The satellite's logger
 * @returns {Promise<string>} The primary's instance name
 */
const joinPrimary = async (ctx, client, log) => {
  const { cluster } = ctx.config;
  // Older primaries reject unknown fields in the join body.
  if (cluster.nameFromHost && client.supports(NODE_NAME_FEATURE) === null) {
    await client.info();
  }

  const details = {
    labels: cluster.labels,
    capacity: cluster.capacity,
    version: VERSION,
    platform: process.platform,
    capabilities: cluster.capabilities,
  };
  const result = await client.join({
    nodeId: ctx.nodeId,
    name: cluster.nodeName,
    ...(cluster.nameFromHost && client.supports(NODE_NAME_FEATURE)
      ? { nameFromHost: true }
      : {}),
    ...details,
  });

  const kept = result.node?.labels;

  if (kept && !isDeepStrictEqual(new Set(kept), new Set(cluster.labels))) {
    log.warn({ configured: cluster.labels, kept }, LABELS_KEPT);
  }

  // The name is for people: an answer without one must not keep the node out.
  const given = result.node?.name;

  if (given && given !== cluster.nodeName) {
    if (!cluster.nameFromHost && !sameNodeName(given, cluster.nodeName)) {
      log.warn({ asked: cluster.nodeName, name: given }, NAME_NOT_GIVEN);
    }

    const local = await ctx.services.nodes.register({
      id: ctx.nodeId,
      name: given,
      role: 'satellite',
      ...details,
    });
    cluster.nodeName = local.name;
  }

  return result.primary.instance;
};

/**
 * Makes this node's own row match the capabilities the primary holds for it,
 * so its executor stops leasing as soon as an admin switches `agents` off.
 * An older primary sends none, and then nothing changes.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NodeInfo} self - This node's row
 * @param {NodeCapability[] | undefined} capabilities - The primary's set
 * @returns {Promise<void>}
 */
const mirrorCapabilities = async (ctx, self, capabilities) => {
  if (!capabilities || capabilities.join(',') === self.capabilities.join(',')) {
    return;
  }

  await ctx.services.nodes.setCapabilities(
    ctx.nodeId,
    {
      enable: capabilities,
      disable: self.capabilities.filter(
        capability => !capabilities.includes(capability)
      ),
    },
    { by: 'primary' }
  );
};

/**
 * The job limit this node applies, for its heartbeat. Liveness matters more
 * than the limit, so a failure to work it out is logged and the heartbeat
 * goes without it.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Logger} log - The satellite's logger
 * @returns {Promise<{ jobCapacity?: JobCapacity }>} The limit, when known
 */
const capacityStats = async (ctx, log) => {
  try {
    const jobCapacity = await ownJobCapacity(ctx);

    return { jobCapacity };
  } catch (error) {
    log.warn({ err: error }, 'could not work out the job limit to report');

    return {};
  }
};

/**
 * Sends one heartbeat. While the primary is out of reach its rules may
 * change, so this node leases nothing again until the next answer.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RemoteQueueClient} client - The primary's client
 * @param {Record<string, unknown>} stats - What this node reports
 * @returns {ReturnType<RemoteQueueClient['nodeHeartbeat']>} The answer
 */
const report = async (ctx, client, stats) => {
  try {
    const answer = await client.nodeHeartbeat({ stats });

    return answer;
  } catch (error) {
    noteRules(ctx, false, rulesState(ctx).problem);

    throw error;
  }
};

/**
 * Heartbeats with the host stats, the job limit this node applies, which
 * comes from its own settings the primary cannot read, its build id, whether
 * it has an agent user, which Git hooks need, why it could not apply the
 * primary's rules, and whether the primary's accounts are signed in here. Then
 * mirrors the primary's drain flag and capabilities and follows its accounts,
 * the limits its dashboard set for this node and its rules. The rules come
 * last, since jobs may be leased from then on. What it reports rides in the
 * stats, which an older primary keeps without reading.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RemoteQueueClient} client - The primary's client
 * @param {Logger} log - The satellite's logger
 * @returns {Promise<void>}
 */
const heartbeat = async (ctx, client, log) => {
  const self = await ctx.services.nodes.get(ctx.nodeId);
  const capacity = await capacityStats(ctx, log);
  const build = await ownBuild();
  const logins = await loginStats(ctx, log);
  const gitSandbox = sandboxProblemOf(ctx.nodeId);
  const launchProblem = startProblemOf(ctx.nodeId);
  const cloneProblem = cloneProblemOf(ctx.nodeId);
  const diskProblem = diskProblemOf(ctx.nodeId);
  const limits = await ctx.services.usageWindows
    ?.list({ includeUnreportedCodex: true })
    .catch(() => undefined);
  const result = await report(ctx, client, {
    ...self.stats,
    ...capacity,
    ...logins,
    ...agentStats(ctx),
    ...(limits && {
      codexLimits: limits
        .filter(record => record.provider === 'codex')
        .slice(0, 100),
    }),
    // An alert here stays here, and jobs wait on the primary. Nothing is
    // said before the first try, so the primary keeps what it knows.
    ...(gitSandbox !== undefined && { gitSandbox }),
    ...(launchProblem !== undefined && { launchProblem }),
    ...(cloneProblem !== undefined && { cloneProblem }),
    ...(diskProblem !== undefined && { diskProblem }),
    build,
    agentUser: ctx.config.executor.agentUser !== null,
    rulesProblem: rulesState(ctx).problem,
  });

  if (result.draining !== self.draining) {
    await ctx.services.nodes.setDraining(ctx.nodeId, result.draining, {
      by: 'primary',
    });
  }

  await mirrorCapabilities(ctx, self, result.capabilities);
  await followAccounts(ctx, result.accounts, log);
  await followLimits(ctx, result.limits, log);
  await followRules(ctx, result.rules, log);
  await followCopy(ctx, client, log);
};

/**
 * Whether the primary takes a node's ops in its tunnel hello: an older one
 * closes the tunnel on a field it does not know. Asked again before every
 * hello, since a tunnel that dropped because the primary restarted often
 * reconnects before the next heartbeat would tell this node it was upgraded.
 * When the primary cannot be asked, the last answer stands.
 *
 * @param {RemoteQueueClient} client - The primary's client
 * @returns {Promise<boolean>} True when it says it does
 */
export const primaryTakesOps = async client => {
  try {
    await client.info();
  } catch {
    // The last join or heartbeat's answer stands.
  }

  return client.supports(TUNNEL_OPS_FEATURE) === true;
};

/**
 * Runs rounds until aborted, waiting the delay each round asks for.
 *
 * @param {() => Promise<number>} round - Runs one round and returns the
 * delay before the next
 * @param {AbortSignal} signal - Aborted by `stop`
 * @returns {Promise<void>}
 */
const runRounds = async (round, signal) => {
  let delay = 0;

  while (!signal.aborted) {
    try {
      await sleep(delay, undefined, { signal, ref: false });
    } catch {
      return;
    }

    delay = await round();
  }
};

/**
 * How often to heartbeat, and how long to wait after rounds that failed.
 *
 * @param {SatelliteOptions & { client: RemoteQueueClient }} options - The
 * primary's client and the timings that are given
 * @returns {{ intervalMs: number, retryMinMs: number, retryMaxMs: number }}
 * The timings
 */
const roundTimings = ({
  client,
  intervalMs = HEARTBEAT_MS,
  retryMinMs = RETRY_MIN_MS,
  retryMaxMs = RETRY_MAX_MS,
}) => ({
  intervalMs,
  retryMinMs,
  retryMaxMs: longestWait(client.baseUrl, retryMaxMs),
});

/**
 * Keeps a satellite registered on its primary: joins (binding the node token
 * to this node id), then heartbeats every 15 s with the host stats the local
 * metrics module keeps on this node's row. Rejoins when the primary forgot
 * the node, and mirrors the primary's drain flag locally so the executor
 * stops leasing. Once joined, it opens the node's tunnel, which then carries
 * these calls and the primary's calls to the node. Never throws: an
 * unreachable primary is retried with backoff.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {SatelliteOptions & { client: RemoteQueueClient }} options - The
 * primary's client, the heartbeat interval, the retry backoff and the
 * tunnel's timings
 * @returns
 * {{ runOnce: () => Promise<boolean>, isJoined: () => boolean, start: () => void, stop: () => Promise<void> }}
 * The agent
 */
export const createSatelliteAgent = (ctx, options) => {
  const { client } = options;
  const log = ctx.log.child({ component: 'satellite' });
  const { intervalMs, retryMinMs, retryMaxMs } = roundTimings(options);
  let joined = false;
  let failures = 0;

  /** @type {AbortController | null} */
  let controller = null;

  /** @type {Promise<void> | null} */
  let running = null;

  /**
   * Joins if needed, then heartbeats. Failures are counted and logged.
   *
   * @returns {Promise<boolean>} True when the round reached the primary
   */
  const round = async () => {
    await forgetRemoved(ctx, log);
    await expireCopy(ctx, client.baseUrl, log);

    try {
      if (!joined) {
        const instance = await joinPrimary(ctx, client, log);

        joined = true;
        log.info({ primary: client.baseUrl, instance }, 'joined the primary');
        // The primary accepts a tunnel only from a joined node, so it opens
        // after the first join; it keeps reconnecting on its own after that.
        client.tunnel?.start({
          nodeId: ctx.nodeId,
          handlers: createNodeOps(ctx),
          log,
          /**
           * Whether to name this node's ops in the next hello.
           *
           * @returns {Promise<boolean>} True when the primary takes them
           */
          announce: () => primaryTakesOps(client),
          /**
           * This node's `cluster.tunnel` timings, read before every
           * connection.
           *
           * @returns {Promise<ClientTimings>} The timings
           */
          timings: () => tunnelTimings(ctx),
          ...options.tunnel,
        });
      }

      await heartbeat(ctx, client, log);
      failures = 0;

      return true;
    } catch (error) {
      failures += 1;

      const forgotten = isVespiaryError(error) && FORGOTTEN.has(error.code);
      joined &&= !forgotten;
      await dropRefusedCopy(ctx, error, log);

      const loud = failures === 1 || failures % WARN_EVERY_FAILURES === 0;

      log[loud ? 'warn' : 'debug'](
        { err: error, failures },
        'satellite could not reach the primary'
      );

      return false;
    }
  };

  /**
   * Runs a round and works out the wait before the next: the interval, or a
   * doubling backoff after failures.
   *
   * @returns {Promise<number>} The delay in ms
   */
  const timedRound = async () => {
    const reached = await round();
    const backoff = retryMinMs * 2 ** Math.min(failures - 1, MAX_BACKOFF_STEPS);

    return reached ? intervalMs : Math.min(retryMaxMs, backoff);
  };

  return {
    runOnce: round,

    /**
     * Whether this node is joined to the primary.
     *
     * @returns {boolean} True once a join succeeded and was not forgotten
     */
    isJoined: () => joined,

    /**
     * Starts joining and heartbeating in the background.
     *
     * @returns {void}
     */
    start() {
      controller = new AbortController();
      running = runRounds(timedRound, controller.signal);
    },

    /**
     * Stops after the round in flight, if any.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      controller?.abort();
      await running;
      await client.tunnel?.stop();
    },
  };
};
