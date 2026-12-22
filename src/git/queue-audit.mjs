import { randomUUID } from 'node:crypto';

import { hasErrorCode } from '#core/errors.mjs';

import { resolveApproval } from './queue-alerts.mjs';
import { saveLane } from './queue-state.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */

const namespace = 'merge.audit';

/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} old - Leased snapshot
 * @param {Lane} lane - Confirmed result
 * @param {{entry:Entry,operator?:string,observedBase?:string,outcome?:string}} outcome - Tested commits and optional reconciler */
export async function saveOutcome(
  ctx,
  old,
  lane,
  { entry: e, operator, observedBase, outcome }
) {
  const key = randomUUID();
  const { kv } = ctx.services;
  const record = {
    actor: operator ?? e.actor ?? 'unknown',
    via: 'merge-queue',
    action: e.state === 'landed' ? 'merge.landed' : 'merge.not-landed',
    target: e.id,
    data: {
      reason: e.reason,
      checks: e.checks,
      results: e.results,
      baseline: e.baseline,
      review: e.review,
      repair: e.repair?.verified,
      old: e.base,
      new: e.candidate,
      observedBase,
      outcome,
      base: lane.base,
      project: lane.project,
      approver: e.actor,
      reconciledBy: operator,
      confirmedAt: ctx.clock.now(),
    },
  };
  await kv.transaction(async () => {
    await saveLane(ctx, old, lane);
    await kv.set(namespace, key, record);
    await stageLanding(ctx, e);
    if (e.state === 'landed') {
      await resolveApproval(ctx, lane, e);
      await ctx.services.ci.landed(lane.project, lane.base);
    }
  });
  return key;
}

/** Claim and deliver atomically so a crash cannot duplicate the audit.
 * @param {ModuleContext} ctx - Daemon
 * @param {string} [key] - Newly persisted outcome, or drain all pending rows */
export async function deliver(ctx, key) {
  const { kv, audit } = ctx.services;
  let keys;
  if (key) {
    keys = [key];
  } else {
    keys = await kv.keys(namespace);
  }
  for (const id of keys) {
    try {
      await kv.transaction(async () => {
        const row = await kv.get(namespace, id);
        if (!row) {
          return;
        }
        const claimed = await kv.compareAndSet(namespace, id, row, undefined);
        if (claimed) {
          await audit.record(row);
        }
      });
    } catch (error) {
      ctx.log.warn({ err: error }, 'Will retry merge queue audit');
    }
  }
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Entry} e - Confirmed queue entry */
async function stageLanding(ctx, e) {
  if (e.state === 'landed' && e.candidate) {
    const job = await ctx.services.jobs.get(e.id).catch(error => {
      if (hasErrorCode(error, 'E_NOT_FOUND')) {
        return null;
      }
      throw error;
    });
    if (job) {
      await ctx.services.issues.stageOutcome(job, 'landing', {
        commit: e.candidate,
      });
    }
  }
}
