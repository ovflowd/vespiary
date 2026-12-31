import { conflict, isVespiaryError } from '#core/errors.mjs';

import { dropLooks } from './drop-looks.mjs';
import { edit, sortEntries } from './edit-entry.mjs';
import { activeWork, effortsOf } from './entry-work.mjs';
import { policyFor } from './policy.mjs';
import { reviewed, saveLane } from './state.mjs';
import { readable } from './summary.mjs';

/** @import {z} from 'zod' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './merge.mjs' */
/** @import { controls } from './control.mjs' */

/** @param {string} action - Queue command
 * @returns {boolean} Whether it covers every failed entry */
export const coversFailed = action =>
  action === 'retry-failed' || action === 'remove-failed';

/** The next pass would retire a retried entry whose fix is still open.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Entry} e - Failed work
 * @returns {Promise<boolean>} Whether its approval still stands */
async function approved(ctx, p, e) {
  try {
    const job = await ctx.services.jobs.get(e.id);
    await reviewed(ctx, p, job);
    return true;
  } catch (error) {
    if (!isVespiaryError(error)) {
      throw error;
    }
    return false;
  }
}

/**
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {boolean} retry - Require a current approving review
 * @returns {Promise<Entry[]>} Failed entries eligible for the command
 */
async function eligibleFailed(ctx, p, lane, retry) {
  const failed = [];
  const policy = await policyFor(ctx, p);
  const efforts = await effortsOf(ctx, lane, policy);
  // The dashboard does not list work that somebody is on as failed.
  const idle = lane.entries.filter(
    row => row.state === 'failed' && !activeWork(efforts.get(row.id)?.work)
  );
  for (const e of idle) {
    if (!retry) {
      failed.push(e);
      continue;
    }
    const ready = await approved(ctx, p, e);
    if (ready) {
      failed.push(e);
    }
  }
  return failed;
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {boolean} retry - Require a current approving review
 * @returns {Promise<{entries:{id:string,title?:string,reason?:string}[]}>} Named entries eligible for the command
 */
export async function previewFailed(ctx, p, lane, retry) {
  const failed = await eligibleFailed(ctx, p, lane, retry);
  const labels = await ctx.services.jobs.mergeLabels(failed.map(e => e.id));
  return {
    entries: failed.map(e => ({
      id: e.id,
      title: labels.get(e.id)?.title,
      reason: e.reason ? readable(e.reason) : undefined,
    })),
  };
}

/** One transition for the whole group, with the usual record for each entry.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {{old:Lane,lane:Lane}} queue - Snapshot and updated copy
 * @param {{input:z.infer<typeof controls> & {batch?:{id:string,requested:number}},actor:string,behind?:{actorPersonId?:string|null,tokenId?:string}}} command - Owner request, with the person and token behind it for the audit log */
export async function changeFailed(
  ctx,
  p,
  { old, lane },
  { input, actor, behind }
) {
  const action = input.action === 'retry-failed' ? 'retry' : 'remove';
  const failed = await eligibleFailed(ctx, p, lane, action === 'retry');
  if (input.failedIds) {
    const confirmed = new Set(input.failedIds);
    if (
      confirmed.size !== failed.length ||
      failed.some(e => !confirmed.has(e.id))
    ) {
      throw conflict(
        'Eligible failed entries changed. Open the confirmation again.'
      );
    }
  }
  if (!failed.length) {
    throw conflict(
      action === 'retry'
        ? 'No failed entries that can be retried'
        : 'No failed entries'
    );
  }
  for (const { id } of failed) {
    edit(lane.entries, { action, id }, { by: actor, at: ctx.clock.now() });
  }
  sortEntries(lane.entries);
  await saveLane(ctx, old, lane);
  await dropLooks(ctx, old, lane);
  for (const { id } of failed) {
    await ctx.services.audit.record({
      actor,
      ...behind,
      via: 'merge-queue',
      action: `merge.${action}`,
      target: id,
      data: {
        action: input.action,
        id,
        base: lane.base,
        batch: input.batch,
      },
    });
  }
}
