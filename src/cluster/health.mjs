import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { ownBuild } from '#core/build.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { every, stopTimers } from '#core/schedule.mjs';
import { scrubText } from '#core/scrub.mjs';
import { viewedJobCapacity } from '#executor/capacity.mjs';
import { olderMembers, resolveRules } from '#services/landing-rules.mjs';

import {
  KV_DISK_KEY,
  KV_LAUNCH_KEY,
  KV_CLONE_KEY,
  KV_NAMESPACE,
  KV_SANDBOX_KEY,
  KV_STALE_KEY,
  MONITOR_MS,
  SANDBOX_REASON_MAX,
  STALE_AFTER_MS,
} from './constants.mjs';
import { forwardOf, forwardViews } from './forward-state.mjs';
import { recentPool } from './pool-reading.mjs';

/** @import { JobCapacity } from '#executor/types.d.ts' */
/** @import { NodeInfo } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   LeaderInfo,
 *   MonitorOptions,
 *   NodeHealth,
 *   NodeView,
 * } from './types.d.ts'
 */

/**
 * Capabilities that need the node up: its jobs or runners stop when it goes
 * quiet. A node with none of them (a laptop that only shares files) may
 * sleep.
 */
const ALWAYS_ON = new Set(['agents', 'runners']);

/** A build id as a satellite reports it in its heartbeat's stats. */
const reportedBuild = z.string().regex(/^[0-9a-f]{12}$/);

/**
 * Whether a node still heartbeats.
 *
 * @param {NodeInfo} node - The node row
 * @param {number} now - The current time in ms
 * @param {number} [staleAfterMs] - How long without a heartbeat is stale
 * @returns {NodeHealth} `online` within the threshold; past it `stale`, or
 * `asleep` for a node that runs nothing needing it up, which raises no alert
 */
export const nodeHealth = (node, now, staleAfterMs = STALE_AFTER_MS) => {
  if (now - node.lastSeenAt <= staleAfterMs) {
    return 'online';
  }

  return node.capabilities.some(capability => ALWAYS_ON.has(capability))
    ? 'stale'
    : 'asleep';
};

/**
 * Each node's job limit and where it comes from. This node and the nodes
 * sharing its store read the same settings; a satellite reads its own, which
 * it reports in its heartbeat.
 *
 * @param {Pick<ModuleContext, 'services' | 'nodeId'>} ctx - Services and this
 * node
 * @param {NodeInfo[]} nodes - The node rows
 * @returns {Promise<Map<string, JobCapacity>>} Node id → its capacity
 */
const jobCapacities = async (ctx, nodes) => {
  const swarm = await ctx.services.settings.get('swarm');
  /** @type {Map<string, JobCapacity>} */
  const capacities = new Map();

  for (const node of nodes) {
    const shares = node.id === ctx.nodeId || node.role !== 'satellite';
    const runnerSlots = await ctx.services.runners.slotsInUse(node.id);

    capacities.set(
      node.id,
      viewedJobCapacity(node, {
        settings: shares ? swarm.maxConcurrentJobs : null,
        runnerSlots,
      })
    );
  }

  return capacities;
};

/**
 * The build a node runs, and whether this node runs the same. An older
 * satellite and a member sharing the store report none, and are not known to
 * differ.
 *
 * @param {NodeInfo} node - The node row
 * @param {string} selfId - This node
 * @param {string | null} own - This node's build
 * @returns {Pick<NodeView, 'build' | 'sameBuild'>} Both null when not known
 */
const nodeBuild = (node, selfId, own) => {
  const reported = reportedBuild.safeParse(node.stats?.build);
  const build = node.id === selfId ? own : (reported.data ?? null);

  return { build, sameBuild: own && build ? build === own : null };
};

/**
 * Every node with its health, the jobs it holds, the job limit it applies,
 * its build and whether it holds the leader lease (by the lease row, so it
 * reads the same from any member).
 *
 * @param {Pick<ModuleContext, 'services' | 'clock' | 'nodeId'>} ctx - The
 * services, clock and this node
 * @param {{ staleAfterMs?: number, leaseName?: string }} [options] - The
 * stale threshold and the leader lease name
 * @returns {Promise<{ nodes: NodeView[], leader: LeaderInfo | null }>} The
 * cluster view
 */
export const clusterView = async (ctx, options = {}) => {
  const now = ctx.clock.now();
  const nodes = await ctx.services.nodes.list();
  const held = await ctx.services.nodes.held();
  const capacities = await jobCapacities(ctx, nodes);
  const own = await ownBuild();
  const lease = await ctx.services.leases.get(options.leaseName ?? 'leader');
  const leader =
    lease && lease.expiresAt > now
      ? { nodeId: lease.holder, epoch: lease.epoch, expiresAt: lease.expiresAt }
      : null;

  return {
    leader,
    nodes: nodes.map(node => {
      const health = nodeHealth(node, now, options.staleAfterMs);

      return {
        ...node,
        health: health === 'online' && node.draining ? 'draining' : health,
        pool: health === 'online' ? recentPool(node.stats.pool, now) : null,
        lastSeenAgoMs: Math.max(0, now - node.lastSeenAt),
        leader: leader?.nodeId === node.id,
        running: held.get(node.id) ?? 0,
        jobCapacity: /** @type {JobCapacity} */ (capacities.get(node.id)),
        ...nodeBuild(node, ctx.nodeId, own),
      };
    }),
  };
};

/**
 * Appends a node alert event.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NodeInfo} node - The node the alert is about
 * @param {{ level: string, kind: string, text: string }} alert - Its level,
 * kind and text
 * @returns {Promise<void>}
 */
const alertAbout = async (ctx, node, alert) => {
  await ctx.services.eventsLog.append('alert', {
    subject: { kind: 'node', id: node.id },
    data: { ...alert, nodeId: node.id, subjectTitle: node.name },
  });
};

/**
 * What a satellite's own alerts would say: these stay on its machine, so it
 * reports them in its heartbeat.
 *
 * @type {readonly { stat: string, key: string, kind: string, stops: string,
 * works: string, resumes: string }[]}
 */
const NODE_REPORTS = [
  {
    stat: 'gitSandbox',
    key: KV_SANDBOX_KEY,
    kind: 'executor.git_sandbox',
    stops: 'No jobs start on',
    works: 'Git runs in its sandbox again on',
    resumes: '',
  },
  {
    stat: 'diskProblem',
    key: KV_DISK_KEY,
    kind: 'executor.disk_full',
    stops: 'No jobs start on',
    works: 'Jobs find room again on',
    resumes: '',
  },
  {
    stat: 'launchProblem',
    key: KV_LAUNCH_KEY,
    kind: 'executor.launch',
    stops: 'No jobs start on',
    works: 'Jobs start again on',
    resumes:
      '. Fix that there; it leases jobs again by itself once its check passes.',
  },
  {
    stat: 'cloneProblem',
    key: KV_CLONE_KEY,
    kind: 'clone.damaged',
    stops: 'Jobs of a project do not start on',
    works: 'Its clones are sound again on',
    resumes: '',
  },
];

/**
 * What a satellite said since its daemon started: the problem, an empty text
 * where it works, or undefined. Before its first try a daemon says nothing, and
 * the stats of its last start are not about this one.
 *
 * @param {NodeInfo} node - The node row
 * @param {string} stat - Which report
 * @returns {string | undefined} What it said
 */
const reportOf = (node, stat) => {
  const said = node.stats?.[stat];
  return node.lastSeenAt > node.startedAt && typeof said === 'string'
    ? said
    : undefined;
};

/**
 * Raises alerts for satellites that say no jobs start there, once for each start
 * of their daemon, and when they work again. A satellite that has not said yet
 * stays as it was.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NodeInfo[]} nodes - The node rows
 * @param {typeof NODE_REPORTS[number]} report - What they report
 * @returns {Promise<void>}
 */
const checkReport = async (ctx, nodes, report) => {
  const { stat, key, kind, stops, works, resumes } = report;
  const stored = await ctx.services.kv.get(KV_NAMESPACE, key);
  /** @type {Record<string, number>} */
  const known = stored ?? {};
  /** @type {Record<string, number>} */
  const next = {};
  for (const node of nodes.filter(({ role }) => role === 'satellite')) {
    const said = reportOf(node, stat);
    if (said === undefined) {
      if (node.id in known) {
        next[node.id] = known[node.id];
      }
      continue;
    }
    const broken = said !== '';
    if (broken) {
      next[node.id] = node.startedAt;
    }
    if (broken && known[node.id] !== node.startedAt) {
      const reason = scrubText(said, SANDBOX_REASON_MAX).replaceAll(
        /[\p{Cc}\p{Cf}]+/gu,
        ' '
      );
      await alertAbout(ctx, node, {
        level: 'error',
        kind,
        // Whoever has that node chooses these words.
        text: `${stops} ${node.name}. It says: “${reason}”${resumes}`,
      });
    } else if (!broken && node.id in known) {
      await alertAbout(ctx, node, {
        level: 'info',
        kind: `${kind}_works`,
        text: `${works} ${node.name}`,
      });
    }
  }
  if (!isDeepStrictEqual(next, known)) {
    await ctx.services.kv.set(KV_NAMESPACE, key, next);
  }
};

/**
 * Raises alerts for nodes that went stale or came back since the last check,
 * and stores the new stale set.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {number} staleAfterMs - How long without a heartbeat is stale
 * @returns {Promise<void>}
 */
const checkNodes = async (ctx, staleAfterMs) => {
  if (!ctx.isLeader()) {
    return;
  }

  const now = ctx.clock.now();
  const nodes = await ctx.services.nodes.list();
  const stored = await ctx.services.kv.get(KV_NAMESPACE, KV_STALE_KEY);
  const knownIds = new Set(Array.isArray(stored) ? stored : []);
  const stale = nodes.filter(
    node => nodeHealth(node, now, staleAfterMs) === 'stale'
  );
  // Keep tracking an outage already reported, even if the node is drained
  // during it. A drain alone does not mean that the node came back.
  const staleIds = new Set(
    stale
      .filter(node => !node.draining || knownIds.has(node.id))
      .map(node => node.id)
  );
  const forwards = await forwardViews(ctx);

  for (const node of stale.filter(
    item => !item.draining && !knownIds.has(item.id)
  )) {
    const minutes = Math.round((now - node.lastSeenAt) / MINUTE_MS);
    const { forward } = forwardOf(forwards, node.id);
    const why = forward?.error
      ? ` The SSH connection to it is down. ${forward.error}`
      : '';

    await alertAbout(ctx, node, {
      level: 'warn',
      kind: 'node.stale',
      text: `Node ${node.name} stopped heartbeating (last seen ${minutes} min ago); its jobs are requeued once their leases expire.${why}`,
    });
  }

  for (const node of nodes) {
    if (knownIds.has(node.id) && !staleIds.has(node.id)) {
      await alertAbout(ctx, node, {
        level: 'info',
        kind: 'node.recovered',
        text: `Node ${node.name} is back.`,
      });
    }
  }

  const next = [...staleIds].toSorted();

  if (next.join(',') !== [...knownIds].toSorted().join(',')) {
    await ctx.services.kv.set(KV_NAMESPACE, KV_STALE_KEY, next);
  }
  for (const report of NODE_REPORTS) {
    await checkReport(ctx, nodes, report);
  }
  await checkQueue(ctx, nodes);
};

/**
 * A member on a release without the landing approval rule lands on one
 * approval once it leads. It writes its own row, so nothing keeps it from
 * joining or coming back: say so, once for each of its starts. Every member
 * checks, because the older one may be leading.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
const checkOlderMembers = async ctx => {
  const { kv, nodes, settings, projects, eventsLog } = ctx.services;
  const defaults = await settings.get('landing');
  const known = await projects.list();
  const several = [
    defaults,
    ...known.map(p => resolveRules(defaults, p.providerOverrides)),
  ].some(({ minApprovals }) => minApprovals > 1);
  const all = await nodes.list();
  const behind = several ? olderMembers(all) : [];
  const old = new Map(
    behind.map(node => [`${node.id}:${node.startedAt}`, node])
  );
  const key = 'older-members';
  const previous = await kv.get(KV_NAMESPACE, key);
  const told = new Set(previous ?? []);
  const next = [...old.keys()].toSorted();
  if (next.join(',') === [...told].join(',')) {
    return;
  }
  await kv.transaction(async () => {
    const changed = await kv.compareAndSet(
      KV_NAMESPACE,
      key,
      previous,
      next.length ? next : undefined
    );
    if (!changed) {
      return;
    }
    for (const [start, node] of old) {
      if (told.has(start)) {
        continue;
      }
      await eventsLog.append('alert', {
        subject: { kind: 'node', id: node.id },
        data: {
          level: 'error',
          kind: 'merge.older_member',
          nodeId: node.id,
          subjectTitle: node.name,
          text: `${node.name} runs Vespiary ${node.version}, which lands on one approval. Update or remove it: while it leads, work that needs more lands on one`,
        },
      });
    }
  });
};

/**
 * Leader-side watcher: raises an `alert` event when a node stops
 * heartbeating and another when it comes back. The set of stale nodes lives
 * in `kv`, so a new leader after failover does not repeat alerts the old one
 * already sent.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {MonitorOptions} [options] - Check interval and stale threshold
 * @returns
 * {{ check: () => Promise<void>, start: () => void, stop: () => void }} The
 * monitor
 */
export const createNodeMonitor = (ctx, options = {}) => {
  const log = ctx.log.child({ component: 'node-monitor' });
  const staleAfterMs = options.staleAfterMs ?? STALE_AFTER_MS;

  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  let busy = false;

  /**
   * Runs one check unless one is running; failures are logged.
   *
   * @returns {Promise<void>}
   */
  const check = async () => {
    if (busy) {
      return;
    }

    busy = true;

    try {
      await checkOlderMembers(ctx);
      await checkNodes(ctx, staleAfterMs);
    } catch (error) {
      log.warn({ err: error }, 'node health check failed');
    } finally {
      busy = false;
    }
  };

  return {
    check,

    /**
     * Starts checking periodically.
     *
     * @returns {void}
     */
    start() {
      timer = every(options.intervalMs ?? MONITOR_MS, check, error =>
        log.warn({ err: error }, 'node health check failed')
      );
    },

    /**
     * Stops the periodic health check, once the one under way ended.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      await stopTimers([timer]);
      timer = undefined;
    },
  };
};

/**
 * Persist the start and alert edge across leadership changes. A held subset
 * can stall even while unrelated jobs continue to run.
 * @param {ModuleContext} ctx - Leader
 * @param {NodeInfo[]} nodes - Current heartbeats
 */
async function checkQueue(ctx, nodes) {
  const { kv, queue, jobs, eventsLog } = ctx.services;
  const now = ctx.clock.now();
  const key = 'queue-stall';
  const previous = await kv.get(KV_NAMESPACE, key);
  const counts = await jobs.counts();
  let message = '';
  // A job that waits for a landing is not stuck.
  const waiting = await queue.landingWaiting();
  if (counts.queued > waiting) {
    const held = await queue.holds(nodes);
    if (held.total) {
      // Alerts reach chat channels: leave account names out.
      const reasons = Object.keys(held.reasons).map(reason =>
        reason.replace(/^account .+ (is|belongs) /, 'account $1 ')
      );
      message = `Queue held for over 15 minutes: ${[...new Set(reasons)].join(', ')}`;
    } else if (!counts.running && !counts.leased) {
      const capacities = await jobCapacities(ctx, nodes);
      if (
        nodes.some(
          node =>
            !node.draining &&
            nodeHealth(node, now) === 'online' &&
            Number(capacities.get(node.id)?.limit) > 0
        )
      ) {
        message = 'Queue idle with free slots for over 15 minutes';
      }
    }
  }
  if (!message && !previous) {
    return;
  }
  const since = previous?.since ?? now;
  const raised = Boolean(message && now - since > 15 * MINUTE_MS);
  if (message && previous?.raised === raised) {
    return;
  }
  await kv.transaction(async () => {
    const changed = await kv.compareAndSet(
      KV_NAMESPACE,
      key,
      previous,
      message ? { since, raised } : undefined
    );
    if (changed && (raised || previous?.raised)) {
      await eventsLog.append('alert', {
        subject: { kind: 'queue', id: 'swarm' },
        data: {
          kind: raised ? 'queue.stalled' : 'queue.recovered',
          level: raised ? 'warn' : 'info',
          text: message || 'Queue stall cleared',
        },
      });
    }
  });
}
