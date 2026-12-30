import { DAY_MS } from '#core/constants.mjs';
import { conflict, isVespiaryError } from '#core/errors.mjs';
import { REFUSED } from '#services/refusals.mjs';

import { control } from './control.mjs';
import { VERIFYING_TARGET } from './policy.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Enrollment} from './merge.mjs' */

/** Conflicts with the state of the queue, not with the request. */
const passing = /Queue changed|Landing in progress|needs reconciliation/;

/** Drain review completions in finish order, including ones from a previous leader.
 * @param {ModuleContext} ctx - Leader */
export async function discover(ctx) {
  const { kv } = ctx.services;
  const keys = await kv.keys('merge.reviews');
  for (const key of keys) {
    const item = await kv.get('merge.reviews', key);
    if (!item) {
      continue;
    }
    const legacy = !item.head || !item.review;
    try {
      let request = item;
      if (legacy) {
        request = await recoverEnrollment(ctx, key, item);
      }
      await control(
        ctx,
        { action: 'add', id: request.id, enrollment: request },
        'merge-queue',
        false
      );
    } catch (error) {
      if (isVespiaryError(error) && error.message === VERIFYING_TARGET) {
        continue;
      }
      if (
        !isVespiaryError(error) ||
        !['E_CONFLICT', 'E_NOT_FOUND'].includes(error.code) ||
        passing.test(error.message)
      ) {
        ctx.log.warn({ err: error }, 'Retrying reviewed work');
        continue;
      }
      if (legacy) {
        await ctx.services.eventsLog.append('alert', {
          subject: { kind: 'job', id: item.id },
          data: {
            level: 'warn',
            kind: 'job',
            jobId: item.id,
            text: `Cannot restore merge request ${key} for ${item.id}. ${error.message}. Request a new review.`,
          },
        });
      } else {
        await ctx.services.reviews.finishEnrollment(item, error.message);
        if (!error.message.startsWith('Enable the Git merge queue')) {
          await quietly(ctx, refuse(ctx, item.review, error.message));
        }
      }
    }
    await kv.delete('merge.reviews', key);
  }
  await quietly(ctx, kv.prune(REFUSED, ctx.clock.now() - 30 * DAY_MS));
}

/** Owners see it at once: the queue itself does not change.
 * @param {ModuleContext} ctx - Leader
 * @param {string} review - Approval the queue did not take
 * @param {string} reason - Why not */
async function refuse({ services }, review, reason) {
  await services.kv.set(REFUSED, review, reason);
  await services.eventsLog.append('merge.updated');
}

/** Refusals only explain, so failing to keep one must not stop the pass.
 * @param {ModuleContext} ctx - Leader
 * @param {Promise<unknown>} write - Change of the stored refusals */
async function quietly(ctx, write) {
  try {
    await write;
  } catch (err) {
    ctx.log.warn({ err }, 'Could not keep why the merge queue refused work');
  }
}

/**
 * Old requests identified the approving attempt only in the key. Use its
 * checkout as the expected head, then run all current enrollment checks.
 * @param {ModuleContext} ctx - Leader
 * @param {string} key - Completion time and review id
 * @param {Pick<Enrollment,'id'|'project'> & Partial<Enrollment>} item - Incomplete request
 * @returns {Promise<{ head: string; review: string; project: string; id: string; autopilot?: boolean | undefined; }>}
 * The recovered enrollment pinned to the approving review and its actual head.
 */
async function recoverEnrollment(ctx, key, item) {
  const review = await ctx.services.jobs.latestReview(item.id);
  const head = review?.metadata.baseCommit;
  if (
    !review ||
    review.projectId !== item.project ||
    (key !== `${review.finishedAt}-${review.id}` &&
      !(key === review.id && item.review === review.id)) ||
    typeof head !== 'string' ||
    (item.head !== undefined && item.head !== head) ||
    (item.review !== undefined && item.review !== review.id)
  ) {
    throw conflict('Missing checkout or superseded review');
  }
  return { ...item, head, review: review.id };
}
