import { bindOperations } from '#core/operations.mjs';

import { BACKOFF_BASE_MS, BACKOFF_MAX_MS, LEASE_TTL_MS } from './constants.mjs';
import {
  complete,
  fail,
  heartbeat,
  markRunning,
  reclaimExpired,
  recordFinalCommit,
} from './queue/active.mjs';
import { limitTries, redone } from './queue/agent-tries.mjs';
import { cancel, clear, park, resume, retry } from './queue/control.mjs';
import { enqueue } from './queue/enqueue.mjs';
import { heartbeats } from './queue/heartbeats.mjs';
import { holds, jobHold } from './queue/holds.mjs';
import { setNode } from './queue/job-node.mjs';
import {
  landingWait,
  landingWaiting,
  releaseLanded,
} from './queue/landing-wait.mjs';
import { lease } from './queue/lease/transaction.mjs';
import { list, page, queuedProviders } from './queue/listing.mjs';
import { memoryHistoryStatus, resetMemoryHistory } from './queue/memory.mjs';
import { setModel } from './queue/model.mjs';
import { move, setPriority } from './queue/order.mjs';
import {
  agentResume,
  considerParked,
  explainRetries,
} from './queue/parked-retry.mjs';
import { rerun, rerunInput } from './queue/rerun.mjs';
import { leasedBy } from './queue/rows.mjs';
import { runnerFit } from './queue/runner-fit.mjs';
import { waits } from './queue/waits.mjs';
import { cancelReviews } from './review/cancel-reviews.mjs';

/** @import { QueueDeps, Services } from './types.d.ts' */

/**
 * @import {
 *   QueueOptions,
 *   QueueService,
 *   ServiceDeps,
 * } from './types.d.ts'
 */
/** @import { BoundOperations } from './types.d.ts' */

/**
 * The delay before a failed attempt is picked up again: doubling from 30 s,
 * capped at 15 minutes.
 *
 * @param {number} attempt - The attempts made so far
 * @returns {number} The delay in ms
 */
const defaultBackoffMs = attempt =>
  Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1), BACKOFF_MAX_MS);

/**
 * The crash-safe job queue. Every state change is a single UPDATE guarded
 * by the expected state (and, for lease holders, the lease token), so a
 * node whose lease was reclaimed can never overwrite the job's new owner.
 *
 * @param {ServiceDeps & Pick<QueueDeps, 'paths'>} deps - The store, transactor, clock and master key
 * @param {Pick<Services, 'settings'|'projects'|'accounts'|'issues'|'people'|'approvals'>}
 * services - The settings and projects services
 * @param {QueueOptions} [options] - The lease TTL and retry backoff
 * @returns {BoundOperations<{ agentResume: typeof agentResume, considerParked: typeof considerParked,
 * explainRetries: typeof explainRetries, setModel: typeof setModel, setNode: typeof
 * setNode, enqueue: typeof enqueue, list: typeof list, page: typeof page, queuedProviders: typeof queuedProviders,
 * holds: typeof holds, jobHold: typeof jobHold, releaseLanded: typeof
 * releaseLanded, landingWait: typeof landingWait, landingWaiting: typeof
 * landingWaiting, lease: typeof lease,
 * heartbeat: typeof heartbeat, heartbeats: typeof heartbeats, waits: typeof waits, markRunning: typeof markRunning,
 * complete: typeof complete, fail: typeof fail, reclaimExpired: typeof
 * reclaimExpired, recordFinalCommit: typeof recordFinalCommit,
 * memoryHistoryStatus: typeof memoryHistoryStatus, resetMemoryHistory: typeof
 * resetMemoryHistory, leasedBy: typeof leasedBy, cancelReviews: typeof
 * cancelReviews, runnerFit: typeof runnerFit, cancel: typeof cancel, park:
 * typeof park, resume: typeof resume, retry: typeof retry, rerun: typeof rerun,
 * rerunInput: typeof rerunInput, limitTries: typeof limitTries, redone: typeof redone, move: typeof move, setPriority: typeof
 * setPriority, clear: typeof clear }>} The
 * bound queue operations
 */
export const createQueueService = (deps, services, options = {}) =>
  bindOperations(
    {
      ...deps,
      ...services,
      startedAt: deps.clock.now(),
      cancelJob: cancel.bind(null, deps),
      leaseTtlMs: options.leaseTtlMs ?? LEASE_TTL_MS,
      backoffMs: options.backoffMs ?? defaultBackoffMs,
    },
    {
      agentResume,
      considerParked,
      explainRetries,
      setModel,
      setNode,
      enqueue,
      list,
      page,
      queuedProviders,
      holds,
      jobHold,
      releaseLanded,
      landingWait,
      landingWaiting,
      lease,
      heartbeat,
      heartbeats,
      waits,
      markRunning,
      complete,
      fail,
      reclaimExpired,
      recordFinalCommit,
      memoryHistoryStatus,
      resetMemoryHistory,
      leasedBy,
      cancel,
      cancelReviews,
      runnerFit,
      park,
      resume,
      retry,
      rerun,
      rerunInput,
      limitTries,
      redone,
      move,
      setPriority,
      clear,
    }
  );
