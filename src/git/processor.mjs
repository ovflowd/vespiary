import { z } from 'zod';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { scrubText } from '#services/logs.mjs';

import { approver, remote } from './land.mjs';
import {
  control,
  laneFor,
  nextEntry,
  readLane,
  reviewed,
  saveLane,
} from './merge.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */

/** @param {string[]} baseline - One fingerprint per check
 * @param {string[]} result - Same commands on the proposed commit */
export const regressions = (baseline, result) =>
  result.flatMap((v, i) => (v === 'ok' || baseline[i] === v ? [] : [i + 1]));

/** @param {import('#services/types.d.ts').Job} job - Finished integration
 * @param {Entry} e - Expected base
 * @param {string} sourceHash - Original remote */
function validateIntegration(job, e, sourceHash) {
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
    m.commits !== 1 ||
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
 * @param {number} count - Commands
 * @param {string} sourceHash - Original remote */
async function compare(ctx, e, count, sourceHash) {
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
  e.baseline = reports[0] ?? [];
  const failures = regressions(e.baseline, reports[1] ?? []);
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
    lane.entries.splice(lane.entries.indexOf(e), 1);
    lane.entries.unshift({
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
  const { checks } = laneFor(p).policy;
  const actor = { by: 'merge-queue' };
  const common = { project: p.id, parentId: e.id, maxAttempts: 1 };
  const job = await jobs.get(e.integration ?? '');
  if (['queued', 'leased', 'running'].includes(job.state)) {
    return;
  }
  validateIntegration(job, e, source.metadata.mergeSource);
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
  const { jobs, queue } = ctx.services;
  const { checks } = laneFor(p).policy;
  const actor = { by: 'merge-queue' };
  const common = { project: p.id, parentId: e.id, maxAttempts: 1 };
  if (e.state === 'landing') {
    return land(ctx, p, lane, e);
  }
  const source = await jobs.get(e.id);
  const review = await reviewed(ctx, p, source);
  if (review.id !== e.review || source.metadata.commit !== e.head) {
    throw conflict('Reviewed work changed');
  }
  if (e.state === 'waiting') {
    e.base = await remote(ctx, p, lane, e);
    const integration = await queue.enqueue(
      {
        ...common,
        title: `Integrate ${e.id}`,
        mode: 'rw',
        baseRef: e.base,
        prompt: `Apply the complete reviewed change at ${e.head} onto this checkout of ${e.base} as a single squash. Inspect the merge base and preserve both sides' intent including fixes. Leave changes uncommitted. If unresolved, report BLOCKER on the first line. Otherwise start your final answer with INTEGRATED on a line by itself.`,
        metadata: { mergeMessage: source.metadata.subjectBody ?? source.title },
      },
      actor
    );
    e.integration = integration.id;
    e.state = 'rebasing';
    return;
  }
  if (e.state === 'rebasing') {
    return check(ctx, p, source, e);
  }
  if (e.state === 'checking') {
    await compare(ctx, e, checks.length, source.metadata.mergeSource);
    if (e.state === 'checking') {
      return;
    }
  }
  const who = approver(lane, e, ctx.clock.now());
  if (who) {
    e.actor = who;
    e.state = 'landing';
  }
}
/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - One project */
export async function processProject(ctx, p) {
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  const entry = nextEntry(lane);
  if (!entry) {
    return;
  }
  try {
    await advance(ctx, p, lane, entry);
  } catch (error) {
    entry.state = 'failed';
    entry.reason = scrubText(String(error)).slice(0, 500);
  }
  if (JSON.stringify(old) === JSON.stringify(lane)) {
    return;
  }
  await saveLane(ctx, old, lane);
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
    if (p.sourceKind !== 'git' || !p.defaultBranch || !p.pushBranches) {
      continue;
    }
    try {
      await processProject(ctx, p);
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
      if (p?.sourceKind === 'git' && p.defaultBranch && p.pushBranches) {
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
  const lane = await readLane(ctx, p);
  if (lane.automatic ?? laneFor(p).policy.queueReviewedWork) {
    await control(ctx, { action: 'add', id }, 'merge-queue', false);
  }
}
