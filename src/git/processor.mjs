import { conflict, isVespiaryError } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';

import { sweep } from './equivalence.mjs';
import { compare, validateIntegration } from './evidence.mjs';
import { check, integrate } from './integration.mjs';
import { UnknownSwap, approver, remote, ciReady } from './land.mjs';
import { requestLanding } from './landing-decision.mjs';
import { control, nextEntry, readLane, reviewed, saveLane } from './merge.mjs';
import { saveOutcome, deliver } from './queue-audit.mjs';
import { leaseKey, leased } from './queue-lease.mjs';
import { policyFor } from './queue-policy.mjs';
import { requeue, retryTransient } from './queue-retry.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {QueueWork} from './land.mjs' */
/** @import {Lane,Entry,Enrollment} from './merge.mjs' */

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork} work - Current entry and resources held until persistence */
async function land(ctx, p, work) {
  const { lane, entry: e } = work;
  const { jobs } = ctx.services;
  const policy = await policyFor(ctx, p);
  const source = await jobs.get(e.id);
  if (e.checkedHead !== e.candidate || e.checkedBase !== e.base) {
    return requeue(
      work,
      policy,
      ctx.clock.now(),
      e.checkedHead !== e.candidate
    );
  }
  const integration = await jobs.get(e.integration ?? '');
  const fresh = { ...e };
  validateIntegration(
    integration,
    fresh,
    source.metadata.mergeSource,
    policy.mergeMethod
  );
  if (fresh.candidate !== e.candidate || fresh.branch !== e.branch) {
    return requeue(work, policy, ctx.clock.now(), true);
  }
  await compare(ctx, fresh, policy, source.metadata.mergeSource);
  if (fresh.state !== 'needs decision') {
    throw conflict('Missing checks');
  }
  if (policy.waitForRequiredCI) {
    const ready = await ciReady(ctx, p, lane, e);
    if (!ready) {
      throw conflict('Required checks no longer pass');
    }
  }
  delete e.reason;
  const sha = await remote(ctx, p, work);
  if (sha !== e.candidate) {
    return requeue(work, policy, ctx.clock.now(), sha === e.base);
  }

  e.state = 'landed';
}
/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork} work - Current entry and resources held until persistence */
async function advance(ctx, p, work) {
  const { lane, entry: e } = work;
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
  if (e.state === 'landing') {
    return land(ctx, p, work);
  }
  if (e.state === 'waiting') {
    e.base = await remote(ctx, p, work);
    await integrate(ctx, work, policy, source);
    return;
  }
  if (e.state === 'rebasing') {
    return check(ctx, p, source, work);
  }
  const current = await remote(ctx, p, work);
  if (current !== e.base) {
    return requeue(work, policy, ctx.clock.now());
  }

  const checking = e.state === 'checking';
  if (checking) {
    await compare(ctx, e, policy, source.metadata.mergeSource);
    if (e.state === 'checking') {
      return;
    }
  }
  await requestLanding(ctx, p, work, policy);
  const who = approver(
    lane,
    e,
    ctx.clock.now(),
    policy.approvalMode === 'standing'
  );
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
/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {{base:string,id:string}} claim - Leased branch */
async function processLane(ctx, p, { base, id }) {
  await using cleanup = new AsyncDisposableStack();
  let old = await readLane(ctx, p, base);
  const lane = structuredClone(old);
  const policy = await policyFor(ctx, p);

  await sweep(ctx, p, lane);
  const entry = nextEntry(lane);
  if (!entry || (entry.retryAt ?? 0) > ctx.clock.now()) {
    if (JSON.stringify(old) !== JSON.stringify(lane)) {
      await saveLane(ctx, old, lane);
    }
    return;
  }
  try {
    assertReady(entry, ctx.clock.now());
    if (entry.state === 'landing') {
      entry.inFlight = id;
      await saveLane(ctx, old, lane);
      old = structuredClone(lane);
    }
    await advance(ctx, p, { lane, entry, cleanup });
  } catch (error) {
    const reason = scrubText(String(error)).slice(0, 500);
    if (
      !(error instanceof UnknownSwap) &&
      retryTransient(lane, entry, reason, ctx.clock.now())
    ) {
      await saveLane(ctx, old, lane);
      return;
    }
    if (policy.pauseOnRedBase && entry.baseline?.some(v => v !== 'ok')) {
      lane.paused = true;
    }
    entry.state = error instanceof UnknownSwap ? 'unknown: verify' : 'failed';
    if (error instanceof UnknownSwap) {
      lane.paused = true;
    }
    delete entry.approved;
    entry.reason = reason;
  }
  delete entry.inFlight;
  await persist(ctx, p, old, { lane, entry, cleanup });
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
    let key;
    try {
      key = await saveOutcome(ctx, old, lane, { entry });
    } catch (error) {
      // A lost commit acknowledgement must never overwrite a committed landing.
      ctx.log.warn({ err: error }, 'Uncertain landing commit');
      entry.state = 'unknown: verify';
      delete entry.approved;
      entry.reason = new UnknownSwap().message;
      lane.paused = true;
      await saveLane(ctx, old, lane);
    }
    if (key) {
      await deliver(ctx, key);
    }
  } else {
    await saveLane(ctx, old, lane);
  }
  await notify(ctx, p, lane, entry);
}
/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Processed work */
async function notify(ctx, p, lane, entry) {
  const policy = await policyFor(ctx, p);
  if (
    entry.state === 'failed' &&
    entry.credentials !== 3 &&
    entry.cause !== 'superseded' &&
    policy.queueFixOnFailure
  ) {
    await control(
      ctx,
      { action: 'fix', id: entry.id, base: lane.base },
      'merge-queue',
      true
    );
  }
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
/** Drain review completions in finish order, including ones from a previous leader.
 * @param {ModuleContext} ctx - Leader */
async function discover(ctx) {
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
      if (
        !isVespiaryError(error) ||
        !['E_CONFLICT', 'E_NOT_FOUND'].includes(error.code) ||
        error.message.includes('Queue changed')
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
      }
    }
    await kv.delete('merge.reviews', key);
  }
}

/**
 * Old requests identified the approving attempt only in the key. Use its
 * checkout as the expected head, then run all current enrollment checks.
 * @param {ModuleContext} ctx - Leader
 * @param {string} key - Completion time and review id
 * @param {Pick<Enrollment,'id'|'project'> & Partial<Enrollment>} item - Incomplete request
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

/** @param {Entry} entry - Next work
 * @param {number} now - Leader time */
function assertReady(entry, now) {
  delete entry.retryAt;
  if (
    entry.cause === 'target' &&
    entry.state === 'waiting' &&
    now - (entry.started ?? 0) > 1800000
  ) {
    entry.cause = 'retry-limit';
    throw conflict('Target kept moving for 30 minutes');
  }
  if (entry.inFlight) {
    throw new UnknownSwap();
  }
}
