import { z } from 'zod';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { scrubText } from '#services/logs.mjs';

import { approver, remote, ciReady } from './land.mjs';
import { control, nextEntry, readLane, reviewed, saveLane } from './merge.mjs';
import { policyFor } from './queue-policy.mjs';
import { invalidate, speculate } from './speculation.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */

/** @param {string[]} baseline - One fingerprint per check
 * @param {string[]} result - Same commands on the proposed commit */
export const regressions = (baseline, result) =>
  result.flatMap((v, i) => (v === 'ok' || baseline[i] === v ? [] : [i + 1]));

/** @param {import('#services/types.d.ts').Job} job - Finished integration
 * @param {Entry} e - Expected base
 * @param {string} sourceHash - Original remote
 * @param {string} method - History policy */
function validateIntegration(job, e, sourceHash, method) {
  const m = job.metadata;
  if (
    job.state !== 'succeeded' ||
    !/^INTEGRATED(?:\r?\n|$)/.test(job.resultSummary ?? '') ||
    m.committed !== true ||
    m.pushed !== true ||
    !z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .safeParse(m.commit).success ||
    (method === 'squash' ? m.commits !== 1 : !(m.commits > 0)) ||
    m.baseCommit !== e.base ||
    !z
      .string()
      .regex(/^(?!-)(?!.*\.\.)[\w./-]+$/)
      .safeParse(m.mergeBranch).success ||
    m.mergeSource !== sourceHash
  ) {
    throw conflict(
      job.error ?? job.pushError ?? job.resultSummary ?? 'Integration failed'
    );
  }
  e.branch = m.mergeBranch;
  e.candidate = m.commit;
}
/** @param {ModuleContext} ctx - Leader
 * @param {Entry} e - Work
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Checks
 * @param {string} sourceHash - Original remote */
async function compare(ctx, e, policy, sourceHash) {
  const count = policy.checks.length;
  const { jobs } = ctx.services;
  if (count && e.checks?.length !== 2) {
    throw conflict('Missing check jobs');
  }
  const reports = [];
  for (const id of e.checks ?? []) {
    const job = await jobs.get(id);
    if (['queued', 'leased', 'running'].includes(job.state)) {
      return;
    }
    const report = z
      .array(z.string().regex(/^(?:ok|[1-9]\d*-[a-f0-9]{64})$/))
      .length(count)
      .safeParse(job.metadata.mergeReport);
    if (
      job.state !== 'succeeded' ||
      !report.success ||
      job.metadata.baseCommit !== [e.base, e.candidate][reports.length] ||
      job.metadata.mergeSource !== sourceHash
    ) {
      throw conflict(job.error ?? 'Missing check results');
    }
    reports.push(report.data);
  }
  evaluate(e, reports, policy);
}
/** @param {Entry} e - Candidate
 * @param {string[][]} reports - Baseline and candidate
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Check requirements */
function evaluate(e, reports, policy) {
  e.baseline = reports[0] ?? [];
  if (policy.pauseOnRedBase && e.baseline.some(v => v !== 'ok')) {
    throw conflict('Base checks failed');
  }
  const failures = regressions(
    policy.allowBaselineFailures ? e.baseline : [],
    reports[1] ?? []
  );
  if (failures.length) {
    throw conflict(`New failures in checks ${failures.join(', ')}`);
  }
  e.state = 'needs decision';
}
/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Lane} lane - Working copy
 * @param {Entry} e - Next work */
async function land(ctx, p, lane, e) {
  const sha = await remote(ctx, p, lane, e);
  if (sha !== e.candidate) {
    const policy = await policyFor(ctx, p);
    const retries = (e.retries ?? 0) + 1;
    if (!policy.requeueOnMovedBase || retries > policy.maxRetries) {
      throw conflict('Base moved before landing');
    }
    lane.entries.splice(lane.entries.indexOf(e), 1);
    lane.entries.unshift({
      retries,
      id: e.id,
      head: e.head,
      review: e.review,
      reviewedAt: e.reviewedAt,
      depends: e.depends,
      priority: e.priority,
      state: 'waiting',
    });
    return;
  }
  await ctx.services.audit.record({
    actor: e.actor ?? 'unknown',
    via: 'merge-queue',
    action: 'merge.landed',
    target: e.id,
    data: { old: e.base, new: sha, base: lane.base, project: p.id },
  });
  e.state = 'landed';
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
 * @param {Lane} lane - Working copy
 * @param {Entry} e - Next work */
async function advance(ctx, p, lane, e) {
  const { jobs } = ctx.services;
  const policy = await policyFor(ctx, p);
  if (e.state === 'landing') {
    return land(ctx, p, lane, e);
  }
  const source = await jobs.get(e.id);
  const review = await reviewed(ctx, p, source);
  if (review.id !== e.review || source.metadata.commit !== e.head) {
    throw conflict('Reviewed work changed');
  }
  if (e.state === 'waiting') {
    if (!e.predecessor) {
      e.base = await remote(ctx, p, lane, e);
    }
    await integrate(ctx, e, policy, source);
    return;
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
  const old = await readLane(ctx, p, base);
  const lane = structuredClone(old);
  const policy = await policyFor(ctx, p);
  invalidate(lane);
  let entry = nextEntry(lane);
  if (!entry) {
    return;
  }
  try {
    await advance(ctx, p, lane, entry);
    if (JSON.stringify(old) === JSON.stringify(lane)) {
      const next = speculate(lane, policy.speculativeGroupSize);
      if (next) {
        entry = next;
        await advance(ctx, p, lane, next);
      }
    }
  } catch (error) {
    if (policy.pauseOnRedBase && entry.baseline?.some(v => v !== 'ok')) {
      lane.paused = true;
    }
    entry.state = 'failed';
    entry.reason = scrubText(String(error)).slice(0, 500);
  }
  if (JSON.stringify(old) === JSON.stringify(lane)) {
    return;
  }
  await saveLane(ctx, old, lane);
  if (entry.state === 'failed' && policy.queueFixOnFailure) {
    await control(
      ctx,
      { action: 'fix', id: entry.id, base: lane.base },
      'merge-queue',
      true
    );
  }
  if (['landed', 'failed'].includes(entry.state)) {
    await ctx.services.eventsLog.append('alert', {
      subject: { kind: 'job', id: entry.id },
      data: {
        level: entry.state === 'failed' ? 'warn' : 'info',
        kind: 'job',
        jobId: entry.id,
        text: `${p.name} ${entry.id} ${entry.state} ${entry.reason ?? entry.candidate}`,
      },
    });
  }
}
/** @param {ModuleContext} ctx - Daemon */
export async function tick(ctx) {
  if (!ctx.isLeader()) {
    return;
  }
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
  const { kv, projects } = ctx.services;
  const keys = await kv.keys('merge.reviews');
  for (const key of keys) {
    const item = await kv.get('merge.reviews', key);
    if (!item) {
      continue;
    }
    try {
      const p = await projects.find(item.project);
      if (p?.sourceKind === 'git' && p.pushBranches) {
        await autoAdd(ctx, p, item.id);
      }
    } catch (error) {
      if (
        !isVespiaryError(error) ||
        !['E_CONFLICT', 'E_NOT_FOUND'].includes(error.code) ||
        error.message.includes('Queue changed')
      ) {
        ctx.log.warn({ err: error }, 'Retrying reviewed work');
        continue;
      }
    }
    await kv.delete('merge.reviews', key);
  }
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {string} id - Reviewed job */
async function autoAdd(ctx, p, id) {
  const policy = await policyFor(ctx, p);
  if (!policy.enabled || !policy.bases.length) {
    return;
  }
  const lane = await readLane(ctx, p);
  if (lane.automatic ?? policy.queueReviewedWork) {
    await control(ctx, { action: 'add', id }, 'merge-queue', false);
  }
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
