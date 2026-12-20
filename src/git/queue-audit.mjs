import { randomUUID } from 'node:crypto';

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
    if (e.state === 'landed') {
      await ctx.services.eventsLog.append('alert', {
        subject: { kind: 'job', id: e.id },
        data: {
          level: 'info',
          kind: 'job',
          jobId: e.id,
          text: `${lane.name} ${e.id} landed ${e.reason ?? e.candidate}`,
          alertTitle: 'Merge landed',
          sha: e.candidate,
          details: { message: e.reason },
          severity: 'success',
          resolves: 'review.autopilot',
        },
      });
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
