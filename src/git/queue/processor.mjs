import { conflict } from '#core/errors.mjs';

import { adoptQueues, closeForgotten } from './adoption.mjs';
import { saveOutcome, deliver } from './audit.mjs';
import { advanceBatch, failBatch } from './batch-run.mjs';
import { landingTip, landingUnits } from './batch.mjs';
import { judge } from './check-jobs.mjs';
import { flushDigest } from './digest.mjs';
import { eachQueue } from './each-queue.mjs';
import { discover } from './enrollment.mjs';
import { sweep } from './equivalence.mjs';
import { compare, failedGate, validateIntegration } from './evidence.mjs';
import { awaitsNode, needsPerson } from './failure-cause.mjs';
import { advanceRepairs, repairable, startRepair } from './gate-repair.mjs';
import { ciReady } from './host-ci.mjs';
import { retire } from './hygiene.mjs';
import { confirmLanding } from './inspect-landing.mjs';
import { check, integrate } from './integration.mjs';
import { UnknownSwap, remote } from './land.mjs';
import { ApprovalEnded, withdrawEnded } from './landing-approval.mjs';
import { readyApprover } from './landing-decision.mjs';
import { leaseKey, leased } from './lease.mjs';
import { nextEntry } from './merge.mjs';
import { announce, notify } from './notify.mjs';
import { digest, laneFor, policyFor } from './policy.mjs';
import { retryRepair } from './repair-dispatch.mjs';
import { assertPolicy, verifyRepair } from './repair.mjs';
import { requeue, retryTransient, settledWith, transient } from './retry.mjs';
import { landingMethod } from './reviewed-range.mjs';
import { saveStopped } from './revocation.mjs';
import { waitsForChecks } from './standing-grant.mjs';
import { readLane, reviewed, saveLane, saveTerms } from './state.mjs';
import { failureText } from './summary.mjs';
import { SettingsChanged, settingsChanged } from './terms.mjs';
import { restack, prepareFollowers, selectWork } from './train.mjs';

/** @import { RepairRequest, Lane, Entry, QueuePosition } from './types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { QueueWork } from './land.mjs' */

/** Repeat every check of the evidence for one entry before its commit lands.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Entry} e - Entry that is about to land
 * @param {string} mergeMethod - History policy
 * @returns {Promise<boolean>} False if its candidate changed */
const current = async (ctx, p, e, mergeMethod) => {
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
};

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
 * @param {Set<string>} waiting - Leaders waiting for a person
 * @param {QueueWork} work - Current entry and resources held until persistence
 * @returns {Promise<void>}
 */
const advance = async (ctx, p, waiting, work) => {
  const { lane, entry: e } = work;
  const { jobs } = ctx.services;
  const { policy, terms } = await laneFor(ctx, p, lane.base);
  if (terms !== lane.terms) {
    throw new SettingsChanged();
  }

  const source = await jobs.get(e.id);
  const review = await reviewed(ctx, p, source);
  if (review.id !== e.review || source.metadata.commit !== e.head) {
    retire(e, 'Superseded by newer reviewed work');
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

  return decide(ctx, p, work, { source, policy, waiting });
};
/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - One project
 * @param {string} [base] - Branch
 * @returns {Promise<void>}
 */
export async function processProject(ctx, p, base) {
  const policy = await policyFor(ctx, p);
  const target = base ?? policy.bases[0];

  return leased(ctx, leaseKey(p.source, target), id =>
    processLane(ctx, p, { base: target, id })
  );
}
/** @param {QueuePosition} work - Failed work
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Lane safety
 * @param {unknown} error - Cause */
const park = ({ lane, entry }, policy, error) => {
  const reason = failureText(error);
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
    entry.state === 'landing' ? undefined : settledWith(reason, policy, error);
  entry.state = 'failed';
  // What outlived its own retries is no fault of the work either.
  if (needsPerson(error) || transient(error)) {
    entry.needsPerson = true;
  }
  if (entry.repair) {
    entry.repair.stage = 'parked';
  }
  delete entry.approved;
  entry.awaitsNode = awaitsNode(error) || undefined;
  entry.reason = reason;
};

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
  const read = await readLane(ctx, p, base);
  let old = await saveTerms(ctx, read);
  const lane = structuredClone(old);
  const policy = await policyFor(ctx, p);

  flushDigest(lane, ctx.clock.now());
  await sweep(ctx, p, lane, policy);
  await withdrawEnded(ctx, lane);
  restack(lane);
  const stopped = await advanceRepairs(ctx, p, lane, policy);
  const { entry, waiting } = await selectWork(ctx, lane, policy);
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
    await advance(ctx, p, waiting, { lane, entry, cleanup });
  } catch (error) {
    const again = await startsOver(ctx, p, { lane, entry }, error);
    if (again) {
      restack(lane);
      await saveStopped(ctx, p, { old, lane, entry }, error);
      await announce(ctx, p, lane, stopped);
      return;
    }
    park({ lane, entry }, policy, error);
  }
  restack(lane);
  // A batch prepares its own followers.
  if (nextEntry(lane, waiting) === entry && !entry.batch) {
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
/** Nothing reached the target, so the entry may go on in a later pass. Under new
 * settings that pass drops what it had.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {QueuePosition} work - Interrupted work
 * @param {unknown} error - Cause
 * @returns {Promise<boolean>} False if it failed */
async function startsOver(ctx, p, { lane, entry }, error) {
  if (error instanceof UnknownSwap) {
    return false;
  }
  const changed = await settingsChanged(ctx, lane);
  if (changed || error instanceof ApprovalEnded) {
    delete entry.inFlight;
    await withdrawEnded(ctx, lane);
    return true;
  }
  return retryTransient(lane, entry, error, ctx.clock.now());
}
/** The process stopped between the marker and the saved outcome. A commit that
 * the target already contains needs no owner. Everything else does, because an
 * earlier push could still arrive. So does a host that never answers.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {QueueWork} work - Interrupted landing
 * @param {Lane} old - Snapshot */
async function recover(ctx, p, work, old) {
  const { lane, entry } = work;
  const observedBase = await confirmLanding(ctx, p, lane, entry);
  if (observedBase === null) {
    await saveLane(ctx, old, lane);
    return;
  }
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
/** @param {ModuleContext} ctx - Daemon
 * @param {AbortSignal} [signal] - Ends the pass before its next branch */
export async function tick(ctx, signal) {
  if (ctx.isLeader()) {
    await leased(ctx, 'worker', () => drain(ctx, signal));
  }
}
/** @param {ModuleContext} ctx - Leader
 * @param {AbortSignal} [signal] - Ends the pass before its next branch */
async function drain(ctx, signal) {
  if (!ctx.isLeader()) {
    return;
  }
  await deliver(ctx);
  // Reviewed work must find the entries it replaces.
  await eachQueue(ctx, adoptQueues, signal);
  try {
    await closeForgotten(ctx);
  } catch (error) {
    ctx.log.warn({ err: error }, 'Could not withdraw old landing requests');
  }
  await discover(ctx);
  await eachQueue(ctx, processProject, signal);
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
 * @param {Pick<RepairRequest,'source'|'policy'> & {waiting:Set<string>}} inputs - Current requirements
 * @returns {Promise<void>}
 */
async function decide(ctx, p, work, { source, policy, waiting }) {
  const { entry: e, lane } = work;
  if (e.state === 'checking') {
    // Judging local checks clears the reason. Keep evidence of an existing
    // standing-approval wait until the required-check reader checks it again.
    const waitReason = waitsForChecks(e) ? e.reason : undefined;
    try {
      await judge(ctx, p, e, policy);
    } catch (error) {
      if (failedGate(error) !== 'regression') {
        throw error;
      }
      if (e.repair?.pending) {
        const reason = failureText(error);
        return retryRepair({ ctx, e, source, policy }, reason, {
          rejected: true,
          feedback: reason,
        });
      }
      if (!repairable(e, policy)) {
        throw error;
      }
      return startRepair({ ctx, p, lane, policy }, e, failureText(error));
    }
    if (e.state === 'checking') {
      return;
    }
    if (waitReason && !e.reason) {
      e.reason = waitReason;
    }
  }
  await verifyRepair(ctx, e);
  const who = await readyApprover(ctx, p, work, policy);
  if (who && nextEntry(lane, waiting) === e) {
    e.actor = who;
    e.state = 'landing';
  }
}
