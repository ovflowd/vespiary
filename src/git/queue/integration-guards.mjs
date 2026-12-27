import { conflict } from '#core/errors.mjs';
import { NO_HOOKS } from '#services/queue/node-holds.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { Entry } from './merge.mjs' */

/** A worker that no node can run because of Git hooks would stay queued for
 * good. A node that drains or is silent may still come back for it.
 * @param {ModuleContext} ctx - Leader
 * @param {Job} job - Worker, which only matters while it is queued
 * @param {string} [failure] - What the worker was to repair */
export async function assertHooksRun(ctx, job, failure) {
  if (job.state !== 'queued') {
    return;
  }
  const { nodes, queue } = ctx.services;
  const all = await nodes.list();
  const lastSeenAt = ctx.clock.now();
  const hold = await queue.jobHold(
    job.id,
    all.map(node => ({ ...node, draining: false, lastSeenAt }))
  );
  if (hold === NO_HOOKS) {
    await queue.cancel(job.id, { by: 'merge-queue' });
    const reason = 'No matching node has the agent user that Git hooks need';
    throw conflict(failure ? `${failure}. ${reason}` : reason);
  }
}

/** @param {Entry} e - Active entry
 * @param {Job} job - Integration
 * @param {string} current - Base the worker had to check out */
export function pinCheckout(e, job, current) {
  const { baseCommit } = job.metadata;
  if (
    /checkout is at [a-f0-9]+, not the requested (?:base )?[a-f0-9]+/i.test(
      [job.resultSummary, job.error].join(' ')
    ) ||
    (baseCommit && current !== baseCommit)
  ) {
    throw conflict(`Integration checkout mismatch. Expected ${current}`);
  }
  if (baseCommit === current) {
    e.base = current;
  }
}
