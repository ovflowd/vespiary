import { conflict, isVespiaryError } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';

import { compare, validateIntegration } from './evidence.mjs';
import { UnknownSwap, approver, remote, ciReady } from './land.mjs';
import { requestLanding } from './landing-decision.mjs';
import { control, nextEntry, readLane, reviewed, saveLane } from './merge.mjs';
import { saveOutcome, deliver } from './queue-audit.mjs';
import { leaseKey, leased } from './queue-lease.mjs';
import { policyFor } from './queue-policy.mjs';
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
    return requeue(ctx, p, lane, e);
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
    return requeue(ctx, p, lane, e);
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
  const sha = await remote(ctx, p, work);
  if (sha !== e.candidate) {
    return requeue(ctx, p, lane, e);
  }
  e.state = 'landed';
}
/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Stale work */
async function requeue(ctx, p, lane, e) {
  const policy = await policyFor(ctx, p);
  const retries = (e.retries ?? 0) + 1;
  if (!policy.requeueOnMovedBase || retries > policy.maxRetries) {
    throw conflict('Base or candidate changed too many times');
  }
  lane.entries.splice(lane.entries.indexOf(e), 1);
  lane.entries.unshift({
    retries,
    requester: e.requester,
    author: e.author,
    id: e.id,
    head: e.head,
    review: e.review,
    reviewedAt: e.reviewedAt,
    depends: e.depends,
    priority: e.priority,
    state: 'waiting',
  });
}
/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {import('#services/types.d.ts').Job} source - Reviewed job
 * @param {Entry} e - Next work */
async function check(ctx, p, source, e) {
  const { jobs, queue } = ctx.services;
  const { checks, mergeMethod } = await policyFor(ctx, p);
  const actor = { by: 'merge-queue' };
  const common = { project: p.id, parentId: e.id, maxAttempts: 1 };
  const job = await jobs.get(e.integration ?? '');
  if (['queued', 'leased', 'running'].includes(job.state)) {
    return;
  }
  validateIntegration(job, e, source.metadata.mergeSource, mergeMethod);
  e.checks = [];
  if (checks.length) {
    for (const baseRef of [e.base, e.candidate]) {
      const run = await queue.enqueue(
        {
          ...common,
          title: `Check ${baseRef}`,
          mode: 'ro',
          baseRef,
          prompt: 'Run project merge checks',
          metadata: { checks },
        },
        actor
      );
      e.checks.push(run.id);
    }
  }
  e.state = 'checking';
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
    throw conflict('Reviewed work changed');
  }
  if (e.state === 'landing') {
    return land(ctx, p, work);
  }
  if (e.state === 'waiting') {
    e.base = await remote(ctx, p, work);
    await integrate(ctx, e, policy, source);
    return;
  }
  const current = await remote(ctx, p, work);
  if (current !== e.base) {
    return requeue(ctx, p, lane, e);
  }
  if (e.state === 'rebasing') {
    return check(ctx, p, source, e);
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

  const entry = nextEntry(lane);
  if (!entry) {
    return;
  }
  try {
    if (entry.inFlight) {
      throw new UnknownSwap();
    }
    if (entry.state === 'landing') {
      entry.inFlight = id;
      await saveLane(ctx, old, lane);
      old = structuredClone(lane);
    }
    await advance(ctx, p, { lane, entry, cleanup });
  } catch (error) {
    if (policy.pauseOnRedBase && entry.baseline?.some(v => v !== 'ok')) {
      lane.paused = true;
    }
    entry.state = error instanceof UnknownSwap ? 'unknown: verify' : 'failed';
    if (error instanceof UnknownSwap) {
      lane.paused = true;
    }
    delete entry.approved;
    entry.reason = scrubText(String(error)).slice(0, 500);
  }
  delete entry.inFlight;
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
  if (entry.state === 'failed' && policy.queueFixOnFailure) {
    await control(
      ctx,
      { action: 'fix', id: entry.id, base: lane.base },
      'merge-queue',
      true
    );
  }
  if (['failed', 'unknown: verify'].includes(entry.state)) {
    await ctx.services.eventsLog.append('alert', {
      subject: { kind: 'job', id: entry.id },
      data: {
        level: 'warn',
        kind: 'job',
        jobId: entry.id,
        text: `${p.name} ${entry.id} ${entry.state} ${entry.reason ?? entry.candidate}`,
        alertTitle: `Merge ${entry.state}`,
        sha: entry.candidate,
        details: { message: entry.reason },
      },
    });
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

/** @param {ModuleContext} ctx - Leader
 * @param {Entry} e - Next work
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - History policy
 * @param {import('#services/types.d.ts').Job} source - Reviewed job */
async function integrate(ctx, e, policy, source) {
  const integration = await ctx.services.queue.enqueue(
    {
      project: source.projectId,
      parentId: e.id,
      maxAttempts: 1,
      title: `Integrate ${e.id}`,
      mode: 'rw',
      baseRef: e.base,
      prompt:
        policy.mergeMethod !== 'squash'
          ? `Inspect the reviewed change at ${e.head} for integration onto ${e.base}. Leave the checkout clean. The executor will perform the ${policy.mergeMethod} operation. Start your answer with INTEGRATED alone on a line or BLOCKER if unsafe.`
          : `Apply the complete reviewed change at ${e.head} onto this checkout of ${e.base} as a single squash. Inspect the merge base and preserve both sides' intent including fixes. Leave changes uncommitted. If unresolved, report BLOCKER on the first line. Otherwise start your final answer with INTEGRATED on a line by itself.`,
      metadata: {
        mergeMethod: policy.mergeMethod,
        mergeHead: e.head,
        mergeMessage: source.metadata.subjectBody ?? source.title,
      },
    },
    { by: 'merge-queue' }
  );
  e.integration = integration.id;
  e.state = 'rebasing';
}
