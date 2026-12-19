import { scrubError, scrubText } from '#core/scrub.mjs';
import { jobTotal, viewedJobCapacity } from '#executor/capacity.mjs';
import { runsAgents } from '#services/nodes.mjs';

import {
  ALIVE_UNIT_STATES,
  INACTIVE_UNIT,
  STARTUP_GRACE_MS,
} from '../constants.mjs';
import { localCiHost } from './ci-host.mjs';
import {
  JOB_HISTORY,
  KV_JOBS_PREFIX,
  NAME_PREFIX,
  VERSION_WARN_MS,
} from './constants.mjs';
import { optionWarnings } from './options.mjs';
import { backoff, GithubPass, newGithubMemo } from './pass.mjs';
import {
  forgetRemovedPools,
  satelliteCiHost,
  satellitePools,
} from './satellite.mjs';
import {
  applyEvents,
  nodeTag,
  settleExit,
  startSlot,
  superviseAlive,
} from './slot.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { NodeInfo } from '#services/types.d.ts' */
/**
 * @import {
 *   PoolStatus,
 *   ReconcilerDeps,
 *   RunnerManifest,
 *   RunnerPool,
 *   RunnerSlot,
 *   UnitState,
 * } from '../types.d.ts'
 */
/** @import { GithubMemo } from './pass.mjs' */
/** @import { CiHost, GithubSlotStatus } from './types.d.ts' */

/** The longest start error kept on a slot: a satellite may have written it. */
const MAX_ERROR_TEXT = 500;

/** Pool states that count as down for the alert. */
const BAD = new Set(['down', 'failed', 'degraded', 'blocked']);

/** A pool not meant to run, while runners are still alive and once not. */
const SETTLING = /** @type {Record<string, [string, string]>} */ ({
  stopped: ['stopping', 'stopped'],
  drained: ['draining', 'drained'],
});

/**
 * The prefix of every runner a pool registers: `vsp-<node>-<pool>-`. Only
 * registrations with it are ever deleted as stale.
 *
 * @param {RunnerPool} pool - The pool
 * @param {string} nodeName - Its node's name
 * @returns {string} The prefix
 */
const runnerPrefix = (pool, nodeName) =>
  `${NAME_PREFIX}-${nodeTag(nodeName)}-${pool.id.slice(-4).toLowerCase()}-`;

/**
 * How many more GitHub runners the node may start. A node that runs agents
 * shares its capacity between swarm jobs and every runner slot, warm ones
 * included; a node that only runs CI is bounded by the pool's count alone.
 * A satellite's limit is the one it reports, as it reads its own settings.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RunnerPool} pool - The pool
 * @param {NodeInfo} node - Its node
 * @returns {Promise<number>} How many may start
 */
const nodeRoom = async (ctx, pool, node) => {
  if (!runsAgents(node)) {
    return Number.POSITIVE_INFINITY;
  }

  const swarm = await ctx.services.settings.get('swarm');
  const capacity =
    node.id === ctx.nodeId
      ? (ctx.config?.cluster?.capacity ?? swarm.maxConcurrentJobs)
      : (jobTotal(
          viewedJobCapacity(node, { settings: null, runnerSlots: 0 })
        ) ?? 0);
  const held = await ctx.services.nodes.held();
  const inUse = await ctx.services.runners.slotsInUse(pool.nodeId);

  return capacity - (held.get(pool.nodeId) ?? 0) - inUse;
};

/**
 * Prepends finished jobs to the pool's history, keeping the newest.
 *
 * @param {GithubPass} pass - The pass
 * @returns {Promise<void>}
 */
const recordHistory = async pass => {
  if (pass.finished.length === 0) {
    return;
  }

  const key = `${KV_JOBS_PREFIX}${pass.pool.id}`;
  const stored = await pass.ctx.services.kv.get('runners', key);
  const before = Array.isArray(stored) ? stored : [];

  await pass.ctx.services.kv.set(
    'runners',
    key,
    [...pass.finished.toReversed(), ...before].slice(0, JOB_HISTORY)
  );
};

/**
 * The state of a slot whose unit does not run.
 *
 * @param {GithubPass} pass - The pass
 * @param {GithubSlotStatus} next - Its status
 * @param {{ effective: string, usable: boolean }} wanted - Its effective
 * desired state and whether it is within the pool's count
 * @returns {string} The state
 */
const restingState = (pass, next, wanted) => {
  if (next.outOfService) {
    pass.problems.add('cleanup');

    return 'out-of-service';
  }

  if (wanted.effective !== 'running' || !wanted.usable) {
    return 'disabled';
  }

  return (next.backoffUntil ?? 0) > pass.now ? 'backoff' : 'waiting';
};

/**
 * Observes one slot: its hook events, its registration on GitHub and its
 * unit; drives it if it runs, settles it if it exited.
 *
 * @param {GithubPass} pass - The pass
 * @param {RunnerSlot} slot - The slot
 * @param {UnitState} unit - Its unit
 * @param {boolean} restart - Whether an admin asked to clear faults
 * @returns {Promise<GithubSlotStatus>} Its status
 */
const observeSlot = async (pass, slot, unit, restart) => {
  const { pool } = pass;
  /** @type {GithubSlotStatus} */
  const next = { .../** @type {GithubSlotStatus} */ (slot.status) };
  const events = await pass.host.events(slot.n);
  const done = applyEvents(next, events, { scope: pass.scope, now: pass.now });
  const effective = pool.desired === 'running' ? slot.desired : pool.desired;
  const usable = slot.n <= pool.instances;
  const runners = pass.memo.list?.runners ?? [];
  const registered = runners.find(item => item.name === next.runnerName);

  for (const job of done) {
    pass.finished.push({
      ...job,
      slot: slot.n,
      runner: next.runnerName ?? null,
    });
  }

  if (restart) {
    Object.assign(next, {
      outOfService: null,
      backoffUntil: null,
      fastExits: 0,
    });
  }

  next.registrationId = next.registrationId ?? registered?.id ?? null;
  next.github = registered
    ? { status: registered.status, busy: registered.busy }
    : null;
  next.activeState = unit.activeState;

  if (ALIVE_UNIT_STATES.has(unit.activeState)) {
    await superviseAlive(pass, { slot, next, effective, usable });

    return next;
  }

  if (next.startedAt) {
    await settleExit(pass, slot.n, next, unit);
  }

  next.state = restingState(pass, next, { effective, usable });

  return next;
};

/**
 * Deletes registrations with this pool's prefix that no slot holds: a mint
 * whose answer was lost, a runner that died, or all of them once stopped.
 * Busy ones are left to finish.
 *
 * @param {GithubPass} pass - The pass
 * @param {GithubSlotStatus[]} statuses - The slots
 * @returns {Promise<void>}
 */
const removeStale = async (pass, statuses) => {
  const held = new Set(statuses.map(item => item.runnerName));

  for (const runner of pass.memo.list?.runners ?? []) {
    if (!held.has(runner.name) && !runner.busy) {
      await pass.deregister(runner.id);
    }
  }
};

/**
 * The pool's state from its desired state, its slots and its problems.
 *
 * @param {GithubPass} pass - The pass
 * @param {GithubSlotStatus[]} slots - The slots' statuses
 * @returns {string} The state
 */
const poolState = (pass, slots) => {
  const { pool } = pass;
  const alive = slots.some(slot =>
    ALIVE_UNIT_STATES.has(String(slot.activeState))
  );
  const serving = slots.some(slot => ['idle', 'busy'].includes(slot.state));
  const settling = SETTLING[pool.desired];

  if (settling) {
    return alive ? settling[0] : settling[1];
  }

  if (pass.blocked) {
    return 'blocked';
  }

  if (serving) {
    return pass.problems.has('register') ? 'degraded' : 'running';
  }

  const started = Number(pool.status.startedAt ?? 0);

  return pass.now - started < STARTUP_GRACE_MS ? 'starting' : 'down';
};

/**
 * The pool's status as stored for the API, the dashboard and the alerts.
 *
 * @param {GithubPass} pass - The pass
 * @param {GithubSlotStatus[]} slots - The slots' statuses
 * @param {{ free: number | null, installed: number }} host - Free disk and
 * installed slots
 * @returns {PoolStatus & Record<string, unknown>} The status
 */
const poolStatus = (pass, slots, host) => {
  const { pool, memo } = pass;
  const state = poolState(pass, slots);
  const previous = /** @type {Record<string, any>} */ (pool.status);
  const running = pool.desired === 'running';
  const scope = memo.scope;

  return {
    state,
    busy: slots.filter(item => item.state === 'busy').length,
    idle: slots.filter(item => item.state === 'idle').length,
    installed: host.installed,
    lastError: pass.lastError,
    downSince: BAD.has(state) ? (previous.downSince ?? pass.now) : null,
    appliedRestart: pool.restartGeneration,
    startedAt: running ? (previous.startedAt ?? pass.now) : null,
    backoffUntil: pass.blockedUntil > pass.now ? pass.blockedUntil : null,
    scope: pass.options.scope,
    visibility: scope
      ? { checkedAt: scope.at, allowed: scope.allowed, reason: scope.reason }
      : null,
    runner: {
      version: memo.release.version,
      deprecatesAt: memo.release.deprecatesAt,
    },
    diskFree: host.free,
    // Left on GitHub: a stopped pool is removed only once none are.
    registrations: memo.list ? memo.list.runners.length : null,
    problems: [...pass.problems].toSorted(),
    warnings: [
      ...optionWarnings(pass.options),
      ...(scope?.warnings ?? []),
      ...(memo.list?.truncated
        ? [
            'the scope has more than 10,000 runners: Vespiary reads only the first 10,000, so it may miss stale registrations of its own',
          ]
        : []),
    ],
  };
};

/**
 * Starts one slot. A start that fails (a satellite that timed out or
 * refused, systemd) backs that slot off and is recorded on it, so the pass
 * still records what it saw of every slot: the hook events a satellite has
 * already handed over are not lost.
 *
 * @param {GithubPass} pass - The pass
 * @param {{ slot: RunnerSlot, next: GithubSlotStatus }} target - The slot
 * and its status (changed in place)
 * @param {{ prefix: string, node: string }} names - The name prefix and the
 * node's name
 * @returns {Promise<boolean>} Whether it started
 */
const tryStart = async (pass, target, names) => {
  const { next } = target;

  try {
    const started = await startSlot(pass, target, names);

    next.lastError = null;

    return started;
  } catch (error) {
    next.fastExits = (next.fastExits ?? 0) + 1;
    next.backoffUntil = pass.now + backoff(next.fastExits);
    next.lastError = scrubError(error, MAX_ERROR_TEXT);
    next.state = 'backoff';
    pass.log.warn(
      { err: next.lastError, slot: target.slot.n },
      'starting a GitHub runner failed'
    );

    return false;
  }
};

/**
 * Starts fresh runners in waiting slots while the pool may mint: it should
 * run, its node is not draining, GitHub can be asked, the scope passed its
 * check, the disk is above its floor, a verified runner is cached and the
 * node has room.
 *
 * @param {GithubPass} pass - The pass
 * @param {{ slot: RunnerSlot, next: GithubSlotStatus }[]} waiting - The
 * slots that may start
 * @param {{ prefix: string, node: NodeInfo, lowDisk: boolean }} context
 * - The name prefix, the node and the disk check
 * @returns {Promise<void>}
 */
const fillSlots = async (pass, waiting, context) => {
  const ready =
    pass.pool.desired === 'running' &&
    !context.node.draining &&
    pass.online &&
    !pass.blocked &&
    !context.lowDisk &&
    pass.memo.release.version !== null;

  if (!ready || waiting.length === 0) {
    return;
  }

  let room = await nodeRoom(pass.ctx, pass.pool, context.node);

  for (const target of waiting) {
    if (room <= 0) {
      return;
    }

    const started = await tryStart(pass, target, {
      prefix: context.prefix,
      node: context.node.name,
    });

    if (started) {
      room -= 1;
    }
  }
};

/**
 * Notes the problems the pass saw besides failed calls: an expiring runner
 * version and a refused scope. Failures in a row are counted by the calls
 * themselves, never reset here.
 *
 * @param {GithubPass} pass - The pass
 * @returns {void}
 */
const notePoolProblems = pass => {
  const { deprecatesAt } = pass.memo.release;

  if (deprecatesAt !== null && deprecatesAt - pass.now < VERSION_WARN_MS) {
    pass.problems.add('version');
  }

  if (pass.blocked) {
    pass.problems.add('visibility');
    pass.lastError =
      scrubText(pass.memo.scope?.reason ?? pass.lastError ?? '') || null;
  }
};

/**
 * Reads what a pass needs from GitHub before it looks at slots: the
 * credential, the scope's visibility, the runner list and the release.
 *
 * @param {GithubPass} pass - The pass
 * @param {string} prefix - The pool's name prefix
 * @returns {Promise<void>}
 */
const readGithub = async (pass, prefix) => {
  await pass.connect();
  await pass.checkVisibility();
  await pass.readRunners(prefix);

  if (pass.pool.desired === 'running') {
    await pass.refreshRelease();
  }
};

/**
 * Reconciles one GitHub Actions pool: reads hook events and the runner
 * list, checks visibility, settles runners that exited (cleanup, back-off,
 * history), drains and stops toward the desired state, and starts a fresh
 * JIT runner in each free slot while the node has room. Runner units are
 * systemd's, not the daemon's, so a daemon restart ends no job.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - How to reach GitHub
 * @param {{ pool: RunnerPool, host: CiHost,
 * memo: GithubMemo }} target - The pool, where its slots run and the memo
 * @returns {Promise<void>}
 */
export const reconcileGithubPool = async (ctx, deps, target) => {
  const pass = new GithubPass(ctx, deps, target);
  const { pool, host, memo } = target;
  const install = host.install.slots;
  const restart =
    pool.restartGeneration > Number(pool.status.appliedRestart ?? 0);

  if (restart) {
    // An admin looked: faults and back-offs start over.
    Object.assign(memo, { failures: 0, scope: null });
    pass.blockedUntil = 0;
    pass.lastError = null;
    pass.problems.delete('register');
  }

  if (memo.updatedAt !== pool.updatedAt) {
    // Changed options (scope, group, allowPublic) need a fresh check.
    Object.assign(memo, { scope: null, list: null, updatedAt: pool.updatedAt });
  }

  const node = await ctx.services.nodes.get(pool.nodeId);
  const prefix = runnerPrefix(pool, node.name);

  await readGithub(pass, prefix);

  const installed = new Set(install.map(slot => slot.n));
  const all = await ctx.services.runners.listSlots(pool.id);
  const slots = all.filter(slot => installed.has(slot.n));
  const states = await host.units(slots.map(slot => slot.n));
  const free = await host.diskFree();
  const lowDisk = free !== null && free < pass.options.diskFloorGb * 1024 ** 3;
  /** @type {{ n: number, status: GithubSlotStatus }[]} */
  const results = [];
  /** @type {{ slot: RunnerSlot, next: GithubSlotStatus }[]} */
  const waiting = [];

  if (lowDisk) {
    pass.problems.add('disk');
  }

  for (const slot of slots) {
    const unit = states.get(slot.n) ?? INACTIVE_UNIT;
    const next = await observeSlot(pass, slot, unit, restart);

    results.push({ n: slot.n, status: next });

    if (next.state === 'waiting') {
      waiting.push({ slot, next });
    }
  }

  await fillSlots(pass, waiting, { prefix, node, lowDisk });

  const statuses = results.map(item => item.status);

  await removeStale(pass, statuses);
  notePoolProblems(pass);
  await recordHistory(pass);

  const status = poolStatus(pass, statuses, {
    free,
    installed: install.length,
  });

  if (host.current && !host.current()) {
    // The satellite moved on: the pass of the member it reconnected to is
    // the one that counts.
    return;
  }

  await ctx.services.runners.recordStatus(pool.id, status, results);
};

/**
 * The GitHub part of the reconciler: one memo per pool (client, scope check,
 * runner list, release), for pools on this node and pools on satellites
 * whose tunnel is here. A pool whose slots cannot be reached gets a status
 * that says why.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - systemd, files, GitHub, the host and the
 * tunnels
 * @param {PoolStatus} notInstalled - The status of a pool with no install
 * @returns {{ local: (pool: RunnerPool, manifest: RunnerManifest | null) =>
 * Promise<void>, satellites: () => Promise<void> }} Reconcilers of a pool on
 * this node and of the satellites' pools
 */
export const createGithubReconciler = (ctx, deps, notInstalled) => {
  /** @type {Map<string, GithubMemo>} */
  const memos = new Map();
  const log = ctx.log.child({ component: 'runners' });

  /**
   * The memo of a pool, made on first use.
   *
   * @param {RunnerPool} pool - The pool
   * @returns {GithubMemo} The memo
   */
  const memoOf = pool => {
    let memo = memos.get(pool.id);

    if (!memo) {
      memo = newGithubMemo();
      memos.set(pool.id, memo);
    }

    return memo;
  };

  /**
   * Reconciles a pool with its slots, or records why it cannot.
   *
   * @param {RunnerPool} pool - The pool
   * @param {CiHost | PoolStatus | null} found - Its slots, a status, or
   * null when another node reconciles it
   * @returns {Promise<void>}
   */
  const run = async (pool, found) => {
    if (found === null) {
      return;
    }

    if ('state' in found) {
      await ctx.services.runners.recordStatus(pool.id, found, []);

      return;
    }

    await reconcileGithubPool(ctx, deps, {
      pool,
      host: found,
      memo: memoOf(pool),
    });
  };

  return {
    /**
     * A pool on this node, from its install.
     *
     * @param {RunnerPool} pool - The pool
     * @param {RunnerManifest | null} manifest - The install
     * @returns {Promise<void>}
     */
    local: (pool, manifest) =>
      run(
        pool,
        manifest?.github
          ? localCiHost(deps, manifest, log)
          : {
              ...notInstalled,
              detail: 'run vespiary install runners --kind github as root',
            }
      ),
    /**
     * The pools of satellites whose tunnels this node holds, side by side:
     * one slow satellite does not hold up another's pools. A satellite holds
     * no tunnels and skips this. Memos of pools removed since are dropped.
     *
     * @returns {Promise<void>}
     */
    async satellites() {
      if (!deps.tunnel?.(ctx)) {
        return;
      }

      await forgetRemovedPools(ctx, memos);
      const pools = await satellitePools(ctx);
      const passes = pools.map(async pool => {
        try {
          const found = await satelliteCiHost(ctx, deps, {
            pool,
            notInstalled,
          });

          await run(pool, found);
        } catch (error) {
          const err = scrubError(error);
          log.warn({ err, pool: pool.name }, 'runner reconcile failed');
        }
      });

      await Promise.allSettled(passes);
    },
  };
};
