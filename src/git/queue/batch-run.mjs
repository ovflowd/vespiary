import { approver } from './approvals.mjs';
import { allowLanding, askFor, stepOut } from './aside.mjs';
import {
  candidateFor,
  dissolve,
  failAll,
  landingTip,
  landingUnits,
  releaseAll,
  truncate,
} from './batch.mjs';
import { judge, startChecks } from './check-jobs.mjs';
import { resetCheckWait } from './edit-entry.mjs';
import { unapprove } from './entry-approvals.mjs';
import { compare, failedGate } from './evidence.mjs';
import { beyondBatch } from './failure-cause.mjs';
import { holdRequiredCI } from './host-ci.mjs';
import { enqueueChecks } from './integration.mjs';
import { UnknownSwap } from './land.mjs';
import { ApprovalEnded } from './landing-approval.mjs';
import { transient } from './retry.mjs';
import { holdGranted } from './standing-grant.mjs';
import { failureText } from './summary.mjs';
import { SettingsChanged } from './terms.mjs';
import { prepare } from './train.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {QueueWork} from './land.mjs' */
/** @import {Entry,Lane} from './merge.mjs' */
/** @import {Batch} from './batch.mjs' */
/** @import {Policy} from './retry.mjs' */
/** @typedef {QueueWork & {batch:Batch}} BatchWork */
/** @typedef {{policy:Policy,sourceHash:string}} Inputs */

/** Move one batch a step further. Its members either move together or leave
 * the batch with a recorded reason, and each keeps its own approval.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork} work - Leader of the batch
 * @param {Inputs} inputs - Current requirements
 * @returns {Promise<boolean>} False once the leader continues on its own */
export async function advanceBatch(ctx, p, work, inputs) {
  const { entry: e } = work;
  const { batch } = e;
  if (!batch) {
    return false;
  }
  const { policy } = inputs;
  const batched = { ...work, batch };
  try {
    if (!batch.sealed) {
      await collect(ctx, p, batched, policy);
    }
    if (!batch.sealed) {
      return true;
    }
    if (!batch.passed) {
      if (batch.ids.length === 1 && !batch.probe) {
        delete e.batch;
        await enqueueChecks(ctx, p, { ...work, alone: true }, policy);
        return true;
      }
      const alone = await probe(ctx, p, batched, inputs);
      if (alone || !batch.passed) {
        return !alone;
      }
    }
    await decide(ctx, p, batched, policy);
  } catch (error) {
    failBatch(work, policy, error);
  }
  return true;
}

/** Nothing was written yet, so the members can start over. Without a known
 * culprit each runs alone, which limits this to one repeat per member.
 * @param {QueueWork} work - Leader of the batch
 * @param {Policy} policy - Base requirements
 * @param {unknown} error - Failure outside the checks of one member */
export function failBatch({ lane, entry: e }, policy, error) {
  const reason = failureText(error);
  if (
    error instanceof UnknownSwap ||
    error instanceof SettingsChanged ||
    error instanceof ApprovalEnded ||
    transient(error)
  ) {
    throw error;
  }
  if (
    lane.paused ||
    (policy.pauseOnRedBase && e.baseline?.some(v => v !== 'ok'))
  ) {
    // No entry fails here, so the queue itself has to say why it stopped.
    lane.paused = true;
    lane.pauseReason = reason;
    releaseAll(lane, e);
    return;
  }
  if (beyondBatch(error)) {
    failAll(lane, e, reason);
    return;
  }
  const member = /** @type {any} */ (error)?.details?.member;
  dissolve(lane, e, reason, member);
}

/** Add members until the batch is full or nothing else is waiting when the wait
 * ends. Integrations run one after another, because each builds on the commit
 * before it, so work that does not fit may only use up a limited number.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {BatchWork} work - Open batch
 * @param {Policy} policy - Batch limits */
async function collect(ctx, p, { lane, entry: e, cleanup, batch }, policy) {
  const now = ctx.clock.now();
  const apart = await unlikeLeader(ctx, lane, { leader: e, policy });
  /** Work that needs its own decision must not hold back work that does not.
   * @param {Entry} item - Waiting work
   * @returns {boolean}
   * False for skipped, deferred, or separately authorized work.
   */
  const fits = item =>
    !batch.skipped?.includes(item.id) &&
    (item.retryAt ?? 0) <= now &&
    !apart.has(item);
  for (;;) {
    const units = landingUnits(lane, e);
    const last = /** @type {Entry} */ (units.at(-1));
    if (last.state === 'rebasing') {
      const parent = /** @type {Entry} */ (units.at(-2));
      const work = { lane, entry: last, cleanup, leader: e.id };
      const joined = await prepare(ctx, p, work, parent);
      if (!joined) {
        batch.skipped = [...(batch.skipped ?? []), last.id];
        truncate(lane, e, units.length - 1);
        continue;
      }
      if (last.state === 'rebasing') {
        return;
      }
    }
    if (
      units.length >= policy.batchSize ||
      (batch.skipped?.length ?? 0) >= policy.batchSize
    ) {
      break;
    }
    const next = candidateFor(lane, fits);
    if (!next) {
      const until = batch.opened + policy.batchWaitSeconds * 1000;
      if (now < until) {
        return;
      }
      break;
    }
    const work = { lane, entry: next, cleanup, leader: e.id };
    const joined = await prepare(ctx, p, work, last);
    if (joined) {
      delete next.retryAt;
      batch.ids.push(next.id);
    } else {
      batch.skipped = [...(batch.skipped ?? []), next.id];
    }
  }
  batch.sealed = true;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {{leader:Entry,policy:Policy}} batch - Its first member and limits
 * @returns {Promise<Set<Entry>>} Waiting work that needs a person where the
 * leader does not, or the other way round */
async function unlikeLeader(ctx, lane, { leader, policy }) {
  /** @type {Set<Entry>} */
  const found = new Set();
  const approved = await approver(ctx, lane, leader, policy);
  for (const item of lane.entries) {
    if (item.state === 'waiting') {
      const who = await approver(ctx, lane, item, policy);
      if (Boolean(who) !== Boolean(approved)) {
        found.add(item);
      }
    }
  }
  return found;
}

/** Test the whole batch once. After a failure, test shorter prefixes until one
 * member is known to break the commit below it.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {BatchWork} work - Sealed batch
 * @param {Inputs} inputs - Current requirements
 * @returns {Promise<boolean>} True when only the leader itself failed */
async function probe(ctx, p, work, inputs) {
  const { lane, entry: e, batch } = work;
  if (!batch.probe) {
    await test(ctx, p, { ...work, size: batch.ids.length }, inputs.policy);
  }
  const size = Number(batch.probe);
  const items = landingUnits(lane, e).slice(0, size);
  const view = tested(e, items[size - 1]);
  try {
    const done = await verdict(ctx, p, { lane, view, items }, inputs);
    if (!done) {
      e.checks = view.checks;
      e.checksWait = view.checksWait;
      e.reason = view.reason;
      return false;
    }
    batch.good = size;
    batch.goodChecks = e.checks;
  } catch (error) {
    e.baseline = view.baseline;
    if (beyondBatch(error)) {
      e.results = view.results;
    }
    batch.reason = failure(error);
    batch.bad = size;
  }
  const good = batch.good ?? 0;
  const bad = batch.bad ?? batch.ids.length + 1;
  if (bad - good > 1) {
    const half = { ...work, size: Math.floor((good + bad) / 2) };
    await test(ctx, p, half, inputs.policy);
    return false;
  }
  if (!good) {
    // Its checks already compare this entry alone with the base.
    truncate(lane, e, 1);
    delete e.batch;
    return true;
  }
  if (batch.bad) {
    const id = batch.ids[batch.bad - 1];
    truncate(lane, e, good, { id, reason: batch.reason ?? '' });
  }
  await accept(ctx, work, inputs);
  return false;
}

/** @param {Entry} e - Leader with the check jobs
 * @param {Entry} tip - Last member of the tested prefix
 * @returns {Entry} The prefix as a single candidate on the base of the batch */
const tested = (e, tip) => ({
  ...e,
  state: 'checking',
  candidate: tip.candidate,
});

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {BatchWork & {size:number}} work - Sealed batch and members in the prefix
 * @param {Policy} policy - Checks */
async function test(ctx, p, { lane, entry: e, batch, size }, policy) {
  const { candidate } = landingUnits(lane, e)[size - 1];
  resetCheckWait(e, candidate);
  for (const item of landingUnits(lane, e)) {
    if (item.hostCiWait?.candidate !== candidate) {
      delete item.hostCiWait;
    }
  }
  if (policy.checks.length) {
    // Every prefix has the same target, so one run on it is enough.
    e.checks = batch.probe ? e.checks?.slice(0, -1) : [];
    await startChecks(ctx, p, e, { ref: candidate, policy });
  }
  batch.probe = size;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {{lane:QueueWork['lane'],view:Entry,items:Entry[]}} work - Queue and tested prefix
 * @param {Inputs} inputs - Current requirements
 * @returns {Promise<boolean>} False while checks still run */
async function verdict(ctx, p, { lane, view, items }, { policy }) {
  await judge(ctx, p, view, policy);
  if (view.state === 'checking') {
    return false;
  }
  if (!policy.waitForRequiredCI) {
    for (const item of items) {
      delete item.hostCiWait;
    }
    return true;
  }
  const held = await holdRequiredCI(ctx, p, lane, { entry: view, items });
  return !held;
}

/** The base passed, so a failure of the commit above it belongs to some member,
 * even if its text looks like a network error. Only that member may pay for a
 * retry, and it gets one when it runs alone.
 * @param {unknown} error - Failed comparison
 * @returns {string} Reason, if the tested commits caused it */
function failure(error) {
  const reason = failureText(error);
  if (
    beyondBatch(error) ||
    (!failedGate(error) && !reason.startsWith('Required CI failed'))
  ) {
    throw error;
  }
  return reason;
}

/** @param {ModuleContext} ctx - Leader
 * @param {BatchWork} work - Batch with a passing prefix
 * @param {Inputs} inputs - Current requirements */
async function accept(ctx, { lane, entry: e, batch }, { policy, sourceHash }) {
  e.checks = batch.goodChecks;
  const units = landingUnits(lane, e);
  const tip = landingTip(lane, e);
  const view = tested(e, tip);
  await compare(ctx, view, policy, sourceHash);
  batch.passed = { base: String(e.base), head: String(tip.candidate) };
  for (const item of units) {
    Object.assign(item, {
      state: 'needs decision',
      checks: e.checks,
      results: view.results,
      baseline: view.baseline,
      // The evidence is the tested commit of the batch, which contains this one.
      checkedHead: item.candidate,
      checkedBase: item.base,
    });
    // It says why an earlier try ended.
    delete item.reason;
  }
}

/** One approval never covers another member.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {BatchWork} work - Tested batch
 * @param {Policy} policy - Approval mode */
async function decide(ctx, p, { lane, entry: e }, policy) {
  const units = landingUnits(lane, e);
  const held = await holdGranted(ctx, p, { lane, entry: e }, policy);
  const actors = await askFor(ctx, { lane, units, held }, policy);
  if (!actors.every(Boolean)) {
    stepOut(lane, units, actors);
    return;
  }
  if (!held) {
    allowLanding(e, units, /** @type {string[]} */ (actors));
  }
}

/** One push carries a whole batch, so its outcome is unknown for every member.
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Leader or single entry
 * @param {string} reason - What was observed */
export function doubt(lane, entry, reason) {
  lane.paused = true;
  for (const item of landingUnits(lane, entry)) {
    item.state = 'unknown: verify';
    item.reason = reason;
    unapprove(item);
  }
}
