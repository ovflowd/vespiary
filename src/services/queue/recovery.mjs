import { invalid } from '#core/errors.mjs';

import { toJob } from '../job-model.mjs';
import { sha } from '../review/verdict.mjs';

/** @import {z} from 'zod' */
/** @import {Job, QueueDeps} from '../types.d.ts' */
/** @import {enqueueSchema} from './enqueue.mjs' */

/** @param {QueueDeps} deps - Transaction
 * @param {string} project - Same-project checkout
 * @param {string|undefined} id - Trusted rerun source
 * @returns {Promise<Job|undefined>} Recovery job with its saved inputs */
export async function recoverySource({ store }, project, id) {
  if (!id) {
    return;
  }
  const row = await store.get(
    'SELECT * FROM jobs WHERE id=? AND project_id=?',
    [id, project]
  );
  if (!row || row.kind !== 'agent' || row.mode !== 'rw') {
    return;
  }
  const copy = toJob(row);
  const { recoveryCopy } = copy.metadata;
  if (daemonRecovery(copy.createdBy, copy.metadata)) {
    return copy;
  }
  if (typeof recoveryCopy !== 'string') {
    return;
  }
  if (daemonRecovery(row.recovery_origin, copy.metadata)) {
    return copy;
  }
  // Copies made before provenance was recorded still need the original row.
  const saved = await store.get(
    "SELECT * FROM jobs WHERE id=? AND project_id=? AND kind='agent' AND mode='rw'",
    [recoveryCopy, project]
  );
  if (!saved) {
    throw invalid('The original recovery job is no longer available');
  }
  const original = toJob(saved);
  if (
    original.parentId === copy.parentId &&
    daemonRecovery(original.createdBy, original.metadata)
  ) {
    return {
      ...original,
      metadata: { ...original.metadata, baseCommit: copy.metadata.baseCommit },
    };
  }
}

/** @param {unknown} createdBy - Original daemon identity
 * @param {Job['metadata']} metadata - Saved recovery inputs
 * @returns {boolean} Whether a daemon originally dispatched this recovery */
function daemonRecovery(createdBy, metadata) {
  return (
    (createdBy === 'merge-queue' && metadata.rebuild === true) ||
    (createdBy === 'review-autopilot' && metadata.repairLockfile === true)
  );
}

/** @param {z.output<typeof enqueueSchema>} data - Job
 * @param {Job|undefined} recovery - Trusted rerun source
 * @param {string|undefined} by - Job creator
 * @returns {string|undefined} Parent of a rebuild on the target */
export function recordRebuild(data, recovery, by) {
  const saved = recovery?.metadata.rebuild === true ? recovery : undefined;
  const { rebuild, rebuildBase, rebuildHead, mergeFix } =
    saved?.metadata ?? data.metadata;
  delete data.metadata.rebuild;
  delete data.metadata.rebuildBase;
  delete data.metadata.rebuildHead;
  if (rebuild !== true || (!saved && by !== 'merge-queue')) {
    return;
  }
  const parent = data.parentId;
  if (!parent || parent !== mergeFix || (saved && parent !== saved.parentId)) {
    throw invalid('A rebuild requires its original reviewed job');
  }
  const pins = rebuildRange(rebuildBase, rebuildHead, Boolean(saved));
  data.branch = null;
  if (saved) {
    copyCheckout(data, saved);
  }
  delete data.metadata.fixBranch;
  delete data.metadata.fixCommit;
  Object.assign(data.metadata, {
    rebuild: true,
    queueRepair: true,
    mergeFix,
    ...pins,
  });
  return parent;
}

/** @param {unknown} base - Saved approved base
 * @param {unknown} head - Saved approved head
 * @param {boolean} legacy - Whether to accept a pre-upgrade record
 * @returns {{rebuildBase?:string,rebuildHead?:string}} Validated Git object IDs */
function rebuildRange(base, head, legacy) {
  if (
    typeof base === 'string' &&
    typeof head === 'string' &&
    sha.safeParse(base).success &&
    sha.safeParse(head).success
  ) {
    return { rebuildBase: base, rebuildHead: head };
  }
  if (legacy && base === undefined && head === undefined) {
    return {};
  }
  throw invalid('A rebuild requires the original reviewed range');
}

/** @param {z.output<typeof enqueueSchema>} data - Rerun input
 * @param {Job|undefined} recovery - Trusted rerun source
 * @param {Job|null|undefined} work - Resolved continuation
 * @param {string|null|undefined} requestedBase - Checkout before linking the parent */
export function pinRepairCheckout(data, recovery, work, requestedBase) {
  if (!recovery || recovery.metadata.repairLockfile !== true) {
    return;
  }
  if (
    !work ||
    recovery.parentId !== work.id ||
    !sha.safeParse(recovery.metadata.fixCommit).success
  ) {
    throw invalid('A lockfile repair requires its original work commit');
  }
  data.branch = null;
  data.baseRef = requestedBase;
  copyCheckout(data, recovery);
  Object.assign(data.metadata, {
    repairLockfile: true,
    fixCommit: recovery.metadata.fixCommit,
  });
}

/** @param {z.output<typeof enqueueSchema>} data - Rerun input
 * @param {Job} source - Validated source */
function copyCheckout(data, source) {
  // Run again from the same commit supplies the source's recorded SHA.
  const checkout = source.metadata.baseCommit;
  if (data.baseRef !== checkout || !sha.safeParse(checkout).success) {
    data.baseRef = source.baseRef;
  }
  data.metadata.recoveryCopy = source.metadata.recoveryCopy ?? source.id;
}
