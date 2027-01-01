import { every } from '#core/schedule.mjs';
import { removeCliLogins } from '#git/cli-login.mjs';
import {
  dropDeletedUploads,
  dropUnknownUploads,
} from '#messaging/web-chat.mjs';
import { namespace as usageLeases } from '#services/usage-lease.mjs';

import { USAGE_RECEIPT_TTL_MS } from './constants.mjs';

/** @import { StoreClock } from '#core/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { DEFAULT_INTERVALS } from './constants.mjs' */
/** @import { Shutdown } from './shutdown.mjs' */

/**
 * A lease of its own, not the leader's: an older member that leads the cluster
 * saves no states.
 */
const SETTLE_LEASE = 'settle-tasks';
const SETTLE_LEASE_MS = 30_000;

/** One of its own too: a member from before goals starts none. */
const GOALS_LEASE = 'advance-goals';

/**
 * Saves how far tasks are, and marks those done whose work landed while the jobs
 * that say so are still there. Most turns look only at the tasks whose jobs
 * changed, and now and then one looks at all.
 *
 * @param {Pick<ModuleContext, 'services' | 'nodeId' | 'clock'>} ctx - The
 * services, this node and its clock
 * @param {Pick<typeof DEFAULT_INTERVALS, 'settleTasksMs' | 'settleAllTasksMs'>} intervals
 * - How often a turn comes, and how often it looks at all
 * @returns {() => Promise<void>} One turn, which does nothing while another node
 * has the lease
 */
export const createSettleTurn = ({ services, nodeId, clock }, intervals) => {
  let lastTurn = 0;
  let lastFull = -Infinity;

  return async () => {
    const { acquired } = await services.leases.acquire(
      SETTLE_LEASE,
      nodeId,
      SETTLE_LEASE_MS
    );

    if (!acquired) {
      return;
    }

    const now = clock.now();
    // One interval more, for a change that was not yet committed then.
    const since = lastTurn - intervals.settleTasksMs;
    const full = now - lastFull >= intervals.settleAllTasksMs;
    lastTurn = now;

    if (full) {
      lastFull = now;
    }

    await services.tasks.settle(full ? {} : { since });
  };
};

/**
 * Starts the next tasks of running goals. One node has the turns; if two had,
 * each task would still get one job.
 *
 * @param {Pick<ModuleContext, 'services' | 'nodeId'>} ctx - The services and
 * this node
 * @returns {Promise<void>} Once the turn is over, or at once without the lease
 */
export const goalTurn = async ({ services, nodeId }) => {
  const { acquired } = await services.leases.acquire(
    GOALS_LEASE,
    nodeId,
    SETTLE_LEASE_MS
  );

  if (acquired) {
    await services.tasks.advanceGoals();
  }
};

/**
 * Starts the tasks of a node that keeps the store: a satellite does not.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {typeof DEFAULT_INTERVALS} intervals - The intervals
 * @param {(name: string, ms: number, task: () => Promise<unknown>) => void} periodic - Runs a task periodically
 * @returns {void}
 */
const startPrimaryTimers = (ctx, intervals, periodic) => {
  const { services, log } = ctx;

  periodic(
    'settle-tasks',
    intervals.settleTasksMs,
    createSettleTurn(ctx, intervals)
  );
  periodic('task-goals', intervals.settleTasksMs, () => goalTurn(ctx));
  periodic('landing-waits', intervals.landingWaitsMs, async () => {
    if (!ctx.isLeader()) {
      return;
    }

    const failed = await services.queue.releaseLanded();

    if (failed.length) {
      log.warn({ failed }, 'could not start jobs that wait for a landing');
    }
  });
  periodic('unknown-uploads', intervals.housekeepingMs, () =>
    dropUnknownUploads(ctx)
  );
  // Not at start: an update can still be rolled back then, to a version that
  // cannot read what this seals.
  periodic('seal-chats', intervals.sealChatsMs, () =>
    services.privateText.sealHistory()
  );
};

/**
 * Starts the core periodic tasks: lease reclaim, approval expiry, the node
 * heartbeat, housekeeping, the check of the store's files, the cleanup of
 * dashboard chat files, the sealing of old private chats, jobs that wait for
 * a landing, clock sync and the remote event tail.
 *
 * @param {ModuleContext} ctx - The module context
 * @param
 * {{ store: Store, storeClock: StoreClock | null, intervals: typeof DEFAULT_INTERVALS, shutdown: Shutdown, checkFiles: () => Promise<void> }}
 * core - The store, its clock, the intervals, the teardown and the check of
 * the store's files
 * @returns {void}
 */
export const startTimers = (ctx, core) => {
  const { store, storeClock, intervals, shutdown } = core;
  const { services, log } = ctx;

  /**
   * Runs a task periodically, logging failures.
   *
   * @param {string} name - The task name, for the log
   * @param {number} ms - The interval
   * @param {() => Promise<unknown>} task - The task
   * @returns {void}
   */
  const periodic = (name, ms, task) => {
    shutdown.track(
      every(ms, task, error =>
        log.warn({ err: error, task: name }, 'periodic task failed')
      )
    );
  };

  periodic('reclaim-expired', intervals.reclaimMs, async () => {
    const result = await services.queue.reclaimExpired();

    if (result.requeued.length || result.parked.length) {
      log.warn(result, 'reclaimed jobs with expired leases');
    }
  });
  periodic('expire-approvals', intervals.expireApprovalsMs, () =>
    services.approvals.expireDue()
  );
  periodic('node-heartbeat', intervals.nodeHeartbeatMs, () =>
    services.nodes.heartbeat(ctx.nodeId)
  );
  periodic('housekeeping', intervals.housekeepingMs, async () => {
    await services.webSessions.pruneExpired();
    await services.tokens.revokeOrphans();
    await services.tokens.prune();
    await services.tokenGuard.prune();
    await services.kv.prune(
      usageLeases,
      ctx.clock.now() - USAGE_RECEIPT_TTL_MS
    );

    const logins = await services.git.forgetRemoved();
    await removeCliLogins(ctx.paths.home, logins);
  });
  periodic('request-maintenance', 60_000, async () => {
    await services.requests.closeObsolete();
    await services.requests.checkStale();
  });
  // What tokens did is kept in memory until then: no request writes it.
  periodic('token-use', intervals.tokenUseMs, () =>
    services.tokenGuard.flush()
  );
  periodic('store-files', intervals.storeFilesMs, core.checkFiles);

  // Not only on the leader: a node that led before still has the files it got.
  periodic('deleted-uploads', intervals.deletedUploadsMs, () =>
    dropDeletedUploads(ctx)
  );

  if (ctx.config.cluster.mode !== 'satellite') {
    startPrimaryTimers(ctx, intervals, periodic);
  }

  if (storeClock) {
    periodic('clock-sync', intervals.clockSyncMs, () => storeClock.sync());
  }

  if (store.driver === 'postgres') {
    const stopTail = services.eventsLog.startRemoteTail({
      intervalMs: intervals.eventTailMs,
    });

    shutdown.defer(stopTail);
  }
};
