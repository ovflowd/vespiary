import { randomUUID } from 'node:crypto';

import { hasErrorCode } from '#core/errors.mjs';

import { resolveApproval } from './alerts.mjs';
import { releaseAll } from './batch.mjs';
import { countChecks } from './check-jobs.mjs';
import { saveLane } from './state.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */

const namespace = 'merge.audit';

/** Record each landed or requeued entry with its own approval, issue outcome
 * and audit record, in the transaction that saves the queue.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} old - Leased snapshot
 * @param {Lane} lane - Confirmed result
 * @param {{entries:Entry[],operator?:string,observedBase?:string,outcome?:string}} outcome - Entries of one push and optional reconciler
 * @returns {Promise<string[]>} Pending audit records */
export async function saveOutcome(ctx, old, lane, outcome) {
  const { kv } = ctx.services;
  const { entries } = outcome;
  const [entry] = entries;
  if (entry?.state === 'landed') {
    // Other candidates were bound to the old target. This move was
    // ours, so rebuilding them costs no external rebase retry. Work that
    // stands aside is only built again once people approved it.
    for (const peer of lane.entries) {
      if (
        !peer.stackedOn &&
        !peer.aside &&
        peer.base === entry.base &&
        ['rebasing', 'checking', 'needs decision', 'approved'].includes(
          peer.state
        )
      ) {
        releaseAll(lane, peer);
      }
    }
  }
  const batch = entries.length > 1 ? entries.map(e => e.id) : undefined;
  const records = entries.map(e => ({
    key: randomUUID(),
    value: record(ctx, lane, e, { ...outcome, batch }),
  }));
  await kv.transaction(async () => {
    await saveLane(ctx, old, lane);
    for (const { key, value } of records) {
      await kv.set(namespace, key, value);
    }
    const landed = entries.filter(e => e.state === 'landed');
    for (const e of landed) {
      // The issue links and the approval alert of a repair belong to the work
      // it repaired.
      for (const id of new Set([e.gate?.of ?? e.id, e.id])) {
        await stageLanding(ctx, { id, candidate: e.candidate });
      }
      await resolveApproval(ctx, lane, e);
    }
    if (landed.length) {
      await ctx.services.ci.landed(lane.project, lane.base);
    }
  });
  // The landing is saved, so nothing that fails here may look like a failed one.
  const landed = entries.filter(e => e.state === 'landed');
  const commits = landed.flatMap(e => e.candidate ?? []);
  await countChecks(
    ctx,
    lane,
    commits,
    landed.flatMap(e => e.checks ?? [])
  );
  return records.map(item => item.key);
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Confirmed result
 * @param {Entry} e - Settled entry
 * @param {{operator?:string,observedBase?:string,outcome?:string,batch?:string[]}} context - Reconciler and other members
 * @returns {{ actor: string; via: string; action: string; target: string; data: { reason: string | undefined; checks: string[] | undefined; results: string[] | undefined; baseline: string[] | undefined; review: string; repair: { head: string; base: string; parent: string; reason: string; } | undefined; repairOf: string | undefined; batch: string[] | undefined; old: string | undefined; new: string | undefined; observedBase: string | undefined; outcome: string | undefined; base: string; project: string; approver: string | undefined; reconciledBy: string | undefined; confirmedAt: number; }; }}
 * An audit entry tied to the operator and queue entry where available.
 */
function record(
  ctx,
  lane,
  e,
  { operator, observedBase = e.observedBase, outcome, batch }
) {
  return {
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
      repairOf: e.gate?.of,
      batch,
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
}

/** Claim and deliver atomically so a crash cannot duplicate the audit.
 * @param {ModuleContext} ctx - Daemon
 * @param {string[]} [keys] - Newly persisted outcomes, or drain all pending rows */
export async function deliver(ctx, keys) {
  const { kv, audit } = ctx.services;
  let pending = keys;
  if (!pending) {
    pending = await kv.keys(namespace);
  }
  for (const id of pending) {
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
 * @param {Pick<Entry,'id'|'candidate'>} e - Landed job and commit */
async function stageLanding(ctx, e) {
  if (e.candidate) {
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
