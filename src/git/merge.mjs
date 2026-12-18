import { z } from 'zod';

import { baseBranch } from '#config/sections/merge-queue.mjs';
import { conflict, forbidden } from '#core/errors.mjs';

import { digest, policyFor, laneFor, commitRoot } from './queue-policy.mjs';
/** @import {Project, Job} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/**
 * @typedef {{id:string,head:string,reviewedAt:number,review:string,priority:number,depends:string[],state:string,base?:string,integration?:string,baseline?:string[],checks?:string[],candidate?:string,branch?:string,reason?:string,approved?:string,actor?:string,predecessor?:string,retries?:number,fix?:string}} Entry
 * @typedef {{project:string,name:string,base:string,key:string,paused:boolean,automatic?:boolean,entries:Entry[],grant?:{actor:string,until:number,since:number}}} Lane
 */
export const controls = z.strictObject({
  action: z.enum([
    'add',
    'up',
    'down',
    'priority',
    'approve',
    'remove',
    'retry',
    'pause',
    'resume',
    'grant',
    'revoke',
    'automatic',
    'manual',
    'fix',
  ]),
  id: z.string().min(1).max(100),
  base: baseBranch.optional(),
  priority: z.number().int().min(-1000).max(1000).optional(),
  depends: z.array(z.string().min(1).max(100)).max(50).optional(),
  hours: z.number().int().min(1).max(168).optional(),
  candidate: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
});
const ns = 'merge.queue';
/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Project
 * @param {string} [target] - Requested branch
 * @returns {Promise<Lane>} Current queue
 */
export async function readLane(ctx, p, target) {
  const { key, base } = await laneFor(ctx, p, target);
  const lane = await ctx.services.kv.get(ns, key);
  return (
    lane ?? {
      project: p.id,
      name: p.name,
      base,
      key,
      paused: false,
      entries: [],
    }
  );
}
/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} old - Snapshot
 * @param {Lane} next - Updated copy */
export async function saveLane(ctx, old, next) {
  const { kv } = ctx.services;
  const stored = await kv.get(ns, old.key);
  if (
    (stored && JSON.stringify(old) !== JSON.stringify(stored)) ||
    (!stored && old.entries.length)
  ) {
    throw conflict('Queue changed');
  }
  const saved = await kv.compareAndSet(ns, old.key, stored, next);
  if (!saved) {
    throw conflict('Queue changed');
  }
}
/** @param {ModuleContext} ctx - Daemon */
export async function lanes(ctx) {
  const projects = await ctx.services.projects.list();
  const out = [];
  for (const p of projects) {
    if (p.sourceKind !== 'git' || !p.pushBranches) {
      continue;
    }
    const policy = await policyFor(ctx, p);
    for (const base of policy.enabled ? policy.bases : []) {
      const lane = await readLane(ctx, p, base);
      out.push({
        ...lane,
        approvalHours: policy.approvalHours,
        approvalMode: policy.approvalMode,
        commitRoot: commitRoot(p.source),
        automatic: lane.automatic ?? policy.queueReviewedWork,
        requireSignature: policy.requireSignature,
        checks: policy.checks,
      });
    }
  }
  return out;
}
/** @param {Project} p - Target
 * @param {Job} job - Source job */
function workHead(p, job) {
  const m = job.metadata;
  if (
    job.projectId !== p.id ||
    job.kind !== 'agent' ||
    job.state !== 'succeeded' ||
    m.pushed !== true ||
    !z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .safeParse(m.commit).success ||
    m.mergeSource !== digest(p.source)
  ) {
    throw conflict('Expected pushed work from this remote');
  }
  return m;
}
/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Project
 * @param {Job} job - Latest work */
export async function reviewed(ctx, p, job) {
  const m = workHead(p, job);
  const latest = await ctx.services.jobs.latestRound(job);
  if (latest.id !== job.id) {
    throw conflict('Superseded by another fix round');
  }
  const review = await ctx.services.jobs.latestReview(job.id);
  const summary = review?.resultSummary ?? '';
  if (
    !review ||
    review.projectId !== p.id ||
    review.state !== 'succeeded' ||
    review.mode !== 'ro' ||
    review.metadata.reviewBlocked === true ||
    review.metadata.baseCommit !== m.commit ||
    review.metadata.mergeSource !== m.mergeSource ||
    !/^APPROVED(?:\r?\n|$)/.test(summary) ||
    /^BLOCKER\b/im.test(summary)
  ) {
    throw conflict('Latest review must approve this exact head');
  }
  return review;
}
/** @param {Lane} lane - Current queue */
export function nextEntry(lane) {
  if (lane.paused) {
    return;
  }
  return (
    lane.entries.find(e =>
      ['checking', 'rebasing', 'landing', 'needs decision'].includes(e.state)
    ) ??
    lane.entries.find(
      e =>
        e.state === 'waiting' &&
        e.depends.every(id =>
          lane.entries.some(d => d.id === id && d.state === 'landed')
        )
    )
  );
}

/** @param {Entry[]} entries - In queue order
 * @param {z.infer<typeof controls>} input - Requested edit
 * @param {string} actor - Caller */
function edit(entries, input, actor) {
  const { action, id } = input;
  const index = entries.findIndex(e => e.id === id);
  const entry = entries[index];
  if (!entry || ['landed', 'landing'].includes(entry.state)) {
    throw conflict('No editable entry');
  } else if (
    action === 'approve' &&
    entry.state === 'needs decision' &&
    input.candidate &&
    input.candidate === entry.candidate
  ) {
    entry.approved = actor;
  } else if (action === 'remove') {
    entry.state = 'removed';
  } else if (
    action === 'retry' &&
    ['failed', 'removed'].includes(entry.state)
  ) {
    entries[index] = {
      id,
      reviewedAt: entry.reviewedAt,
      review: entry.review,
      head: entry.head,
      priority: entry.priority,
      depends: entry.depends,
      state: 'waiting',
    };
  } else {
    reorder(entries, index, input);
  }
}
/** @param {Entry[]} entries - In queue order
 * @param {number} index - Current position
 * @param {z.infer<typeof controls>} input - Requested move */
function reorder(entries, index, input) {
  const entry = entries[index];
  const { action } = input;
  if (entry.state === 'waiting' && action === 'priority') {
    entry.priority = input.priority ?? 0;
  } else if (entry.state === 'waiting' && ['up', 'down'].includes(action)) {
    const offset = action === 'up' ? -1 : 1;
    let i = index + offset;
    while (entries[i] && entries[i].state !== 'waiting') {
      i += offset;
    }
    if (entries[i]) {
      entry.priority = entries[i].priority;
      [entries[index], entries[i]] = [entries[i], entry];
    }
  } else {
    throw conflict('Action no longer available');
  }
}
/** @param {ModuleContext} ctx - Daemon
 * @param {z.infer<typeof controls>} input - Command */
async function resolveWork(ctx, { action, id }) {
  const { jobs } = ctx.services;
  let job = null;
  if (
    !['pause', 'resume', 'grant', 'revoke', 'automatic', 'manual'].includes(
      action
    )
  ) {
    job = await jobs.get(id);
    if (action === 'add') {
      job = await jobs.latestRound(job);
    }
  }
  return job;
}
/** @param {Lane} lane - Project queue
 * @param {z.infer<typeof controls>} input - Command
 * @param {string} actor - Owner
 * @param {number} now - Grant start */
function configure(lane, input, actor, now) {
  const { action } = input;
  if (action === 'grant') {
    lane.grant = {
      actor,
      since: now,
      until: now + (input.hours ?? 1) * 3600000,
    };
  } else if (action === 'revoke') {
    delete lane.grant;
  } else if (action === 'automatic' || action === 'manual') {
    lane.automatic = action === 'automatic';
  } else {
    lane.paused = action === 'pause';
  }
}
/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Project
 * @param {Job} job - Failed work
 * @param {string} actor - Operator */
async function fix(ctx, lane, job, actor) {
  const e = lane.entries.find(item => item.id === job.id);
  if (e?.state !== 'failed' || e.fix || !job.branch) {
    throw conflict('No failed work to fix');
  }
  const root = job.branch.replace(/-r\d+$/, '');
  const round = Number(job.branch.match(/-r(\d+)$/)?.[1] ?? 0) + 1;
  const child = await ctx.services.queue.enqueue(
    {
      project: job.projectId,
      parentId: job.id,
      title: `Fix integration of ${job.id}`,
      prompt: `Resolve the integration failure of ${job.id}. See integration job ${e.integration ?? 'unavailable'} and check jobs ${e.checks?.join(', ') ?? 'unavailable'}. Preserve the original change and leave a fix for review.`,
      mode: 'rw',
      baseRef: e.head,
      branch: `${root}-r${round}`,
    },
    { by: actor }
  );
  e.fix = child.id;
}
/** @param {ModuleContext} ctx - Daemon
 * @param {z.infer<typeof controls>} input - Validated command
 * @param {string} actor - Caller
 * @param {boolean} owner - Owner session or local socket */
export async function control(ctx, input, actor, owner) {
  const { action } = input;
  if (!['add', 'up', 'down', 'priority'].includes(action) && !owner) {
    throw forbidden('Owner approval required');
  }
  const { projects, audit } = ctx.services;
  const job = await resolveWork(ctx, input);
  const id = job?.id ?? input.id;
  const p = await projects.get(job?.projectId ?? id);
  const old = await readLane(ctx, p, input.base);
  const lane = structuredClone(old);
  const entries = lane.entries;

  if (!job) {
    const policy = await policyFor(ctx, p);
    if (action === 'grant' && policy.approvalMode !== 'standing') {
      throw conflict('Select standing approval in merge queue settings first');
    }
    configure(
      lane,
      { ...input, hours: input.hours ?? policy.approvalHours },
      actor,
      ctx.clock.now()
    );
  } else if (action === 'fix') {
    await fix(ctx, lane, job, actor);
  } else if (action === 'add') {
    const review = await reviewed(ctx, p, job);
    if (owner) {
      const removed = entries.findIndex(
        e => e.id === job.id && e.state === 'removed'
      );
      if (removed >= 0) {
        entries.splice(removed, 1);
      }
    }
    addReviewed(entries, job, review, input);
  } else {
    edit(entries, input, actor);
  }
  entries.sort((a, b) => {
    if (a.state === 'waiting' && b.state === 'waiting') {
      return b.priority - a.priority;
    }
    return Number(a.state === 'waiting') - Number(b.state === 'waiting');
  });
  await saveLane(ctx, old, lane);
  await audit.record({
    actor,
    via: 'merge-queue',
    action: `merge.${action}`,
    target: id,
    data: input,
  });
}

/** Invalidate prior checks and decisions on a new review, preserving explicit removals.
 * @param {Entry[]} entries - Queue
 * @param {string} id - Reviewed work
 * @param {string} review - Latest verdict */
function replaceReview(entries, id, review) {
  const index = entries.findIndex(e => e.id === id);
  const existing = entries[index];
  if (!existing) {
    return;
  }
  if (
    existing.review === review ||
    ['removed', 'landed', 'landing'].includes(existing.state)
  ) {
    throw conflict('Already queued');
  }
  entries.splice(index, 1);
  return existing;
}

/** @param {Entry[]} entries - Queue
 * @param {Job} job - Reviewed work
 * @param {Job} review - Latest verdict
 * @param {z.infer<typeof controls>} input - Ordering */
function addReviewed(entries, job, review, input) {
  const { id } = job;
  const previous = replaceReview(entries, id, review.id);
  const depends = input.depends ?? previous?.depends ?? [];
  if (
    depends.some(d => !entries.some(e => e.id === d && e.state !== 'removed'))
  ) {
    throw conflict('Queue dependencies first');
  }
  entries.push({
    id,
    reviewedAt: Number(review.finishedAt),
    review: review.id,
    head: job.metadata.commit,
    depends,
    priority: input.priority ?? previous?.priority ?? 0,
    state: 'waiting',
  });
}
