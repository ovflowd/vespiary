import { conflict } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';

import { advanceBatch, failBatch } from './batch-run.mjs';
import { landingTip, landingUnits } from './batch.mjs';
import { discover } from './enrollment.mjs';
import { sweep } from './equivalence.mjs';
import { compare, failedGate, validateIntegration } from './evidence.mjs';
import { advanceRepairs, repairable, startRepair } from './gate-repair.mjs';
import { confirmLanding } from './inspect-landing.mjs';
import { check, integrate } from './integration.mjs';
import { UnknownSwap, approver, remote, ciReady } from './land.mjs';
import { requestLanding } from './landing-decision.mjs';
import { nextEntry, readLane, reviewed, saveLane } from './merge.mjs';
import { saveOutcome, deliver } from './queue-audit.mjs';
import { leaseKey, leased } from './queue-lease.mjs';
import { announce, notify } from './queue-notify.mjs';
import { digest, policyFor } from './queue-policy.mjs';
import { requeue, retryTransient, settledWith } from './queue-retry.mjs';
import { assertPolicy, retryRepair, verifyRepair } from './repair.mjs';
import { landingMethod } from './reviewed-range.mjs';
import { restack, prepareFollowers } from './train.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {QueueWork} from './land.mjs' */
/** @import {Lane,Entry} from './merge.mjs' */

/** Repeat every check of the evidence for one entry before its commit lands.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Entry} e - Entry that is about to land
 * @param {string} mergeMethod - History policy
 * @returns {Promise<boolean>} False if its candidate changed */
async function current(ctx, p, e, mergeMethod) {
  const { jobs } = ctx.services;
  if (e.direct) {
    // Entries from before the upgrade can hold a rejected commit.
    if (e.head !== e.candidate || e.reworked) {
      throw conflict('Reviewed candidate changed. Retry to build a new one');
    }
    return true;
  }
  const integration = await jobs.get(e.integration ?? '');
  const fresh = { ...e };
  validateIntegration(
    integration,
    fresh,
    digest(p.source),
    landingMethod(e, mergeMethod)
  );
  return fresh.candidate === e.candidate && fresh.branch === e.branch;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork} work - Entry or batch, and resources held until persistence
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Requirements
 * @returns {Promise<{candidate:boolean}|undefined>} Set if the work must start over */
async function land(ctx, p, work, policy) {
  const { lane, entry: e } = work;
  const units = landingUnits(lane, e);
  const tip = landingTip(lane, e);
  const covered = e.batch
    ? e.batch.passed?.base === e.base && e.batch.passed?.head === tip.candidate
    : e.checkedHead === e.candidate && e.checkedBase === e.base;
  if (!covered) {
    return { candidate: e.checkedHead !== e.candidate };
  }
  for (const item of units) {
    const same = await current(ctx, p, item, policy.mergeMethod);
    if (!same) {
      return { candidate: true };
    }
  }
  const fresh = { ...e, candidate: tip.candidate };
  await compare(ctx, fresh, policy, digest(p.source));
  if (fresh.state !== 'needs decision') {
    throw conflict('Missing checks');
  }
  if (policy.waitForRequiredCI) {
    const ready = await ciReady(ctx, p, lane, fresh);
    if (!ready) {
      throw conflict('Required checks no longer pass');
    }
  }
  for (const item of units) {
    delete item.reason;
  }
  const sha = await remote(ctx, p, work);
  if (sha !== tip.candidate) {
    return { candidate: sha === e.base };
  }
  for (const item of units) {
    item.state = 'landed';
  }
}
/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork} work - Current entry and resources held until persistence */
async function advance(ctx, p, work) {
  const { entry: e } = work;
  const { jobs } = ctx.services;
  const policy = await policyFor(ctx, p);

  const source = await jobs.get(e.id);
  const review = await reviewed(ctx, p, source);
  if (review.id !== e.review || source.metadata.commit !== e.head) {
    e.state = 'failed';
    e.cause = 'superseded';
    e.reason = 'Superseded by newer reviewed work';
    return;
  }
  await assertPolicy(ctx, e, policy, e.state === 'landing');
  if (e.state === 'landing') {
    let stale;
    try {
      stale = await land(ctx, p, work, policy);
    } catch (error) {
      if (!e.batch) {
        throw error;
      }
      failBatch(work, policy, error);
    }
    if (stale) {
      requeue(work, policy, ctx.clock.now(), stale.candidate);
    }
    return;
  }
  if (e.state === 'waiting') {
    await integrate(ctx, p, work, source);
    return;
  }
  if (e.state === 'rebasing') {
    return check(ctx, p, source, work);
  }
  const tip = await remote(ctx, p, work);
  if (tip !== e.base) {
    return requeue(work, policy, ctx.clock.now());
  }
  const sourceHash = source.metadata.mergeSource;
  const together = await advanceBatch(ctx, p, work, { policy, sourceHash });
  if (together) {
    return;
  }

  return decide(ctx, p, work, { source, policy });
}
/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - One project
 * @param {string} [base] - Branch */
export async function processProject(ctx, p, base) {
  const policy = await policyFor(ctx, p);
  const target = base ?? policy.bases[0];
  return leased(ctx, leaseKey(p.source, target), id =>
    processLane(ctx, p, { base: target, id })
  );
}
/** @param {Pick<QueueWork,'lane'|'entry'>} work - Failed work
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Lane safety
 * @param {unknown} error - Cause
 * @param {string} reason - Scrubbed cause */
function park({ lane, entry }, policy, error, reason) {
  const unknown = error instanceof UnknownSwap;
  if (
    unknown ||
    (policy.pauseOnRedBase && entry.baseline?.some(v => v !== 'ok'))
  ) {
    lane.paused = true;
  }
  if (unknown) {
    doubt(lane, entry, reason);
    return;
  }
  // Only the stored candidate failed right before the push. An older version
  // may have built it, and a new one can still land.
  entry.settled =
    entry.state === 'landing' ? undefined : settledWith(reason, policy);
  entry.state = 'failed';
  if (entry.repair) {
    entry.repair.stage = 'parked';
  }
  delete entry.approved;
  entry.reason = reason;
}

/** One push carries a whole batch, so its outcome is unknown for every member.
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Leader or single entry
 * @param {string} reason - What was observed */
function doubt(lane, entry, reason) {
  lane.paused = true;
  for (const item of landingUnits(lane, entry)) {
    item.state = 'unknown: verify';
    item.reason = reason;
    delete item.approved;
  }
}
/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {{base:string,id:string}} claim - Leased branch */
async function processLane(ctx, p, { base, id }) {
  await using cleanup = new AsyncDisposableStack();
  let old = await readLane(ctx, p, base);
  const lane = structuredClone(old);
  const policy = await policyFor(ctx, p);

  await sweep(ctx, p, lane, policy.staleDays);
  restack(lane);
  const stopped = await advanceRepairs(ctx, p, lane, policy);
  const entry = nextEntry(lane);
  if (!entry || (entry.retryAt ?? 0) > ctx.clock.now()) {
    if (JSON.stringify(old) !== JSON.stringify(lane)) {
      await saveLane(ctx, old, lane);
    }
    await announce(ctx, p, lane, stopped);
    return;
  }
  if (entry.inFlight) {
    await recover(ctx, p, { lane, entry, cleanup }, old);
    return;
  }
  if (entry.state === 'landing') {
    entry.inFlight = id;
    await saveLane(ctx, old, lane);
    old = structuredClone(lane);
  }
  try {
    assertReady(entry);
    await advance(ctx, p, { lane, entry, cleanup });
  } catch (error) {
    const reason = scrubText(String(error)).slice(0, 500);
    if (
      !(error instanceof UnknownSwap) &&
      retryTransient(lane, entry, reason, ctx.clock.now())
    ) {
      restack(lane);
      await saveLane(ctx, old, lane);
      await announce(ctx, p, lane, stopped);
      return;
    }
    park({ lane, entry }, policy, error, reason);
  }
  restack(lane);
  // A batch prepares its own followers.
  if (nextEntry(lane) === entry && !entry.batch) {
    await prepareFollowers(
      ctx,
      p,
      { entry, lane, cleanup },
      policy.preparationConcurrency
    );
  }
  delete entry.inFlight;
  await persist(ctx, p, old, { lane, entry, cleanup });
  await announce(ctx, p, lane, stopped);
}
/** The process stopped between the marker and the saved outcome. A commit that
 * the target already contains needs no owner. Everything else does, because an
 * earlier push could still arrive.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {QueueWork} work - Interrupted landing
 * @param {Lane} old - Snapshot */
async function recover(ctx, p, work, old) {
  const { lane, entry } = work;
  const observedBase = await confirmLanding(ctx, p, lane, entry);
  if (!observedBase) {
    doubt(lane, entry, new UnknownSwap().message);
  }
  for (const item of observedBase ? landingUnits(lane, entry) : []) {
    Object.assign(item, {
      state: 'landed',
      observedBase,
      reason: 'landed (confirmed after an interruption)',
    });
  }
  delete entry.inFlight;
  await persist(ctx, p, old, work);
}
/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {Lane} old - Snapshot
 * @param {QueueWork} work - Updated queue */
async function persist(ctx, p, old, { lane, entry }) {
  if (JSON.stringify(old) === JSON.stringify(lane)) {
    return;
  }
  if (entry.state === 'landed') {
    let keys;
    try {
      const entries = landingUnits(lane, entry);
      keys = await saveOutcome(ctx, old, lane, { entries });
    } catch (error) {
      // A lost commit acknowledgement must never overwrite a committed landing.
      ctx.log.warn({ err: error }, 'Uncertain landing commit');
      doubt(lane, entry, new UnknownSwap().message);
      await saveLane(ctx, old, lane);
    }
    if (keys) {
      await deliver(ctx, keys);
    }
  } else {
    await saveLane(ctx, old, lane);
  }
  await notify(ctx, p, lane, entry);
}
/** @param {ModuleContext} ctx - Daemon */
export async function tick(ctx) {
  if (ctx.isLeader()) {
    await leased(ctx, 'worker', () => drain(ctx));
  }
}
/** @param {ModuleContext} ctx - Leader */
async function drain(ctx) {
  if (!ctx.isLeader()) {
    return;
  }
  await deliver(ctx);
  const projects = await ctx.services.projects.list();
  await discover(ctx);
  for (const p of projects) {
    if (p.sourceKind !== 'git' || !p.pushBranches) {
      continue;
    }
    try {
      const policy = await policyFor(ctx, p);
      for (const base of policy.enabled ? policy.bases : []) {
        await processProject(ctx, p, base);
      }
    } catch (error) {
      ctx.log.warn({ err: error }, 'Merge queue tick failed');
    }
  }
}
/** @param {Entry} entry - Next work
 */
function assertReady(entry) {
  delete entry.retryAt;
  if (entry.unverified) {
    throw conflict(entry.unverified);
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {QueueWork} work - Active entry
 * @param {Pick<import('./repair.mjs').Request,'source'|'policy'>} inputs - Current requirements */
async function decide(ctx, p, work, { source, policy }) {
  const { entry: e, lane } = work;
  const checking = e.state === 'checking';
  if (checking) {
    try {
      await compare(ctx, e, policy, source.metadata.mergeSource);
    } catch (error) {
      if (failedGate(error) !== 'regression') {
        throw error;
      }
      if (e.repair?.pending) {
        return retryRepair({ ctx, e, source, policy }, String(error));
      }
      if (!repairable(e, policy)) {
        throw error;
      }
      return startRepair({ ctx, p, lane, policy }, e, String(error));
    }
    if (e.state === 'checking') {
      return;
    }
  }
  await verifyRepair(ctx, e);
  await requestLanding(ctx, p, work, policy);
  const who = approver(lane, e, ctx.clock.now(), policy);
  if (policy.waitForRequiredCI && (checking || who)) {
    const ready = await ciReady(ctx, p, lane, e);
    if (!ready) {
      e.state = 'checking';
      return;
    }
  }
  if (nextEntry(lane) !== e) {
    return;
  }
  if (who) {
    e.actor = who;
    e.state = 'landing';
  }
}
