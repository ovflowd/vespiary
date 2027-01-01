import { hash } from 'node:crypto';

import { hasErrorCode } from '#core/errors.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { QUEUE_NAMESPACE } from './constants.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { Lane, QueueSettingsContext } from './types.d.ts' */

/** Up to 0.3.0-rc.5 the key was a digest of the settings, so every change of
 * them started another queue and left the last one behind. */
const former = /^[a-f0-9]{64}$/;

/** @param {QueueSettingsContext} ctx - Leader
 * @param {Lane} lane - Queue of an earlier release
 * @returns {Promise<string>} Digest of the remote its work was pushed to, or nothing if no job is left to tell */
const sourceOf = async (ctx, lane) => {
  for (const { id } of lane.entries) {
    try {
      const job = await ctx.services.jobs?.get(id);
      if (typeof job?.metadata.mergeSource === 'string') {
        return job.metadata.mergeSource;
      }
    } catch (error) {
      if (!hasErrorCode(error, 'E_NOT_FOUND')) {
        throw error;
      }
    }
  }
  return '';
};

/** @param {Lane} lane - Queue
 * @returns {number} Its latest review */
const latest = lane => Math.max(0, ...lane.entries.map(e => e.reviewedAt));

/** @param {QueueSettingsContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {{base:string,formerKey:string}} target - Branch, and the key an earlier release gave the current settings
 * @param {ReadonlyMap<string, Lane>} [snapshot] - Queues the caller already read
 * @returns {Promise<Lane[]>} Queues left behind, the one in use until the update first */
export async function leftBehind(ctx, p, { base, formerKey }, snapshot) {
  const { kv } = ctx.services;
  const source = hash('sha256', p.source, 'hex');
  /** @type {Lane[]} */
  const rows = [];
  let keys = snapshot && [...snapshot.keys()];
  if (!snapshot) {
    keys = await kv.keys?.(QUEUE_NAMESPACE);
  }
  for (const key of (keys ?? []).filter(name => former.test(name))) {
    /** @type {Lane|undefined} */
    let lane = snapshot?.get(key);
    if (!snapshot) {
      lane = await kv.get(QUEUE_NAMESPACE, key);
    }
    if (
      lane?.project !== p.id ||
      lane.key !== key ||
      qualifiedBranchName(base) !== qualifiedBranchName(lane.base)
    ) {
      continue;
    }
    // Only the current settings lead to a key that names this remote.
    let from = source;
    if (key !== formerKey) {
      from = await sourceOf(ctx, lane);
    }
    if (from === source) {
      rows.push(lane);
    }
  }
  return rows.toSorted(
    (a, b) =>
      Number(b.key === formerKey) - Number(a.key === formerKey) ||
      latest(b) - latest(a)
  );
}
