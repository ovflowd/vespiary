import { BACKOFF_BASE_MS, BACKOFF_MAX_MS, LEASE_TTL_MS } from './constants.mjs';
import {
  complete,
  fail,
  heartbeat,
  markRunning,
  reclaimExpired,
} from './queue/active.mjs';
import { holds } from './queue/holds.mjs';
import { lease } from './queue/lease.mjs';
import { list, page } from './queue/listing.mjs';
import {
  cancel,
  clear,
  enqueue,
  park,
  resume,
  retry,
} from './queue/manage.mjs';
import { memoryHistoryStatus, resetMemoryHistory } from './queue/memory.mjs';
import { setModel } from './queue/model.mjs';
import { move, setPriority } from './queue/order.mjs';
import { rerun, rerunInput } from './queue/rerun.mjs';
import { leasedBy } from './queue/rows.mjs';
import { bindOperations } from './utils.mjs';

/**
 * @import {
 *   AccountsService,
 *   ApprovalsService,
 *   ProjectsService,
 *   QueueOptions,
 *   QueueService,
 *   ServiceDeps,
 *   SettingsService,
 * } from './types.d.ts'
 */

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
 * @param {ServiceDeps} deps - The store, transactor, clock and master key
 * @param {{ settings: SettingsService, projects: ProjectsService, accounts: AccountsService, approvals: ApprovalsService }}
 * services - The settings and projects services
 * @param {QueueOptions} [options] - The lease TTL and retry backoff
 * @returns The queue service
 */
export const createQueueService = (
  deps,
  { settings, projects, accounts, approvals },
  options = {}
) =>
  bindOperations(
    {
      ...deps,
      settings,
      projects,
      accounts,
      approvals,
      leaseTtlMs: options.leaseTtlMs ?? LEASE_TTL_MS,
      backoffMs: options.backoffMs ?? defaultBackoffMs,
    },
    {
      setModel,
      enqueue,
      list,
      page,
      holds,
      lease,
      heartbeat,
      markRunning,
      complete,
      fail,
      reclaimExpired,
      memoryHistoryStatus,
      resetMemoryHistory,
      leasedBy,
      cancel,
      park,
      resume,
      retry,
      rerun,
      rerunInput,
      move,
      setPriority,
      clear,
    }
  );
