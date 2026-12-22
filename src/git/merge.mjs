import { z } from 'zod';

import { baseBranch } from '#config/sections/merge-queue.mjs';
import { conflict, forbidden } from '#core/errors.mjs';

import {
  assertIdle,
  enrollmentOptions,
  edit,
  needsReconciliation,
  waitingEntry,
} from './edit-entry.mjs';
import { rejectDuplicate } from './equivalence.mjs';
import { inspectCandidate } from './land.mjs';
import { saveOutcome, deliver } from './queue-audit.mjs';
import { leaseKey } from './queue-lease.mjs';
import { policyFor, commitRoot } from './queue-policy.mjs';
import { readLane, saveLane, reviewed, sourceBranch } from './queue-state.mjs';
import { summary } from './queue-summary.mjs';
/** @import {Project, Job} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/**
 * @typedef {{project:string,id:string,head:string,review:string,autopilot?:boolean}} Enrollment
 * @typedef {{id:string,head:string,reviewedAt:number,review:string,priority:number,depends:string[],state:string,base?:string,integration?:string,baseline?:string[],checks?:string[],candidate?:string,observedBase?:string,branch?:string,reason?:string,checkedHead?:string,checkedBase?:string,results?:string[],author?:string,inFlight?:string,requester?:string,approved?:string,approvedBase?:string,approvedHead?:string,actor?:string,decisionRef?:string,retries?:number,fix?:string,sourceBranch?:string,reviewedBase?:string,inspected?:string,rebases?:number,started?:number,transportRetries?:number,credentials?:number,retryAt?:number,attempt?:number,limit?:number,account?:string,alerted?:boolean|string,cause?:string,series?:string,supersededBy?:string,history?:string[],direct?:boolean,stackedOn?:string,repair?:import("./repair.mjs").Repair,range?:{bases:string[],base?:string},unverified?:string,netRange?:boolean,reworked?:boolean,deferred?:string}} Entry
 * @typedef {{project:string,name:string,base:string,key:string,paused:boolean,automatic?:boolean,entries:Entry[],grant?:{actor:string,until:number,since:number}}} Lane
 */
export { readLane, saveLane, reviewed };

const publicActions = new Set(['add', 'up', 'down', 'priority', 'remove']);
export const controls = z.strictObject({
  action: z.enum([
    'add',
    'up',
    'down',
    'priority',
    'approve',
    'remove',
    'retry',
    'inspect',
    'reconcile',
    'pause',
    'resume',
    'grant',
    'revoke',
    'automatic',
    'manual',
    'fix',
  ]),
  outcome: z.enum(['landed', 'landed-descendant', 'not-landed']).optional(),
  id: z.string().min(1).max(100),
  base: baseBranch.optional(),
  priority: z.number().int().min(-1000).max(1000).optional(),
  depends: z.array(z.string().min(1).max(100)).max(50).optional(),
  hours: z.number().int().min(1).max(168).optional(),
  expected: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  candidate: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
});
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
      const lease = await ctx.services.kv.get(
        'merge.leases',
        leaseKey(p.source, base)
      );
      out.push({
        ...lane,
        landingLock:
          lease?.until > ctx.clock.now()
            ? {
                owner: lease.owner,
                started: lease.started,
                heartbeat: lease.heartbeat,
                until: lease.until,
              }
            : undefined,
        entries: summary(lane, ctx.clock.now()),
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
/** @param {Lane} lane - Current queue */
export function nextEntry(lane) {
  if (lane.paused || lane.entries.some(needsReconciliation)) {
    return;
  }
  return (
    lane.entries.find(
      e =>
        !e.stackedOn &&
        [
          'checking',
          'rebasing',
          'landing',
          'approved',
          'needs decision',
        ].includes(e.state)
    ) ??
    lane.entries.find(
      e =>
        !e.stackedOn &&
        e.state === 'waiting' &&
        e.depends.every(id =>
          lane.entries.some(
            d =>
              d.id === id && ['landed', 'landed-equivalent'].includes(d.state)
          )
        )
    )
  );
}

/** @param {ModuleContext} ctx - Daemon
 * @param {z.infer<typeof controls> & {enrollment?:Enrollment}} input - Command */
async function resolveWork(ctx, { action, id, enrollment }) {
  const { jobs } = ctx.services;
  let job = null;
  if (
    !['pause', 'resume', 'grant', 'revoke', 'automatic', 'manual'].includes(
      action
    )
  ) {
    job = await jobs.get(id);
    if (action === 'add' && !enrollment) {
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
  if (e?.state !== 'failed' || e.fix) {
    throw conflict('No failed work to fix');
  }
  const branch = job.branch ?? e.sourceBranch ?? `vespiary/${job.id}`;
  const root = branch.replace(/-r\d+$/, '');
  const round = Number(branch.match(/-r(\d+)$/)?.[1] ?? 0) + 1;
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
 * @param {z.infer<typeof controls> & {enrollment?:Enrollment,batch?:{id:string,requested:number}}} input - Validated command
 * @param {string} actor - Caller
 * @param {boolean} owner - Owner session or local socket */
export async function control(ctx, input, actor, owner) {
  const { action } = input;
  const { projects, audit } = ctx.services;
  const job = await resolveWork(ctx, input);
  const id = job?.id ?? input.id;
  const p = await projects.get(job?.projectId ?? id);
  const old = await readLane(ctx, p, input.base, input.enrollment);
  authorize(old, input, id, owner);
  assertIdle(old.entries);

  if (action === 'reconcile' || action === 'inspect') {
    return resolveOutcome(ctx, p, old, { input, actor });
  }
  const lane = structuredClone(old);
  const entries = lane.entries;
  if (!job) {
    const policy = await policyFor(ctx, p);
    if (action === 'grant' && policy.approvalMode !== 'standing') {
      throw conflict('Select standing approval in merge queue settings first');
    }
    configure(
      lane,
      {
        ...input,
        hours: Math.min(
          input.hours ?? policy.approvalHours,
          policy.approvalHours
        ),
      },
      actor,
      ctx.clock.now()
    );
  } else if (action === 'fix') {
    await fix(ctx, lane, job, actor);
  } else if (action === 'add') {
    const review = await reviewed(ctx, p, job, input.enrollment);
    if (owner) {
      forgetRemoval(entries, job.id);
    }
    addReviewed(entries, job, review, { ...input, requester: actor });
    await rejectDuplicate(ctx, p, lane, job);
  } else {
    edit(entries, input, actor);
  }
  sortEntries(entries);
  await recordLand(ctx, lane, input, actor);
  await saveLane(ctx, old, lane);
  await audit.record({
    actor,
    via: 'merge-queue',
    action: `merge.${action}`,
    target: id,
    data: input,
  });
}

/** @param {Entry[]} entries - Queue
 * @param {Job} job - Reviewed work
 * @param {Job} review - Latest verdict
 * @param {z.infer<typeof controls> & {requester:string}} input - Ordering */
function addReviewed(entries, job, review, input) {
  const { id } = job;
  const { previous, depends } = enrollmentOptions(
    entries,
    id,
    review.id,
    input.depends
  );
  if (previous) {
    entries.splice(entries.indexOf(previous), 1);
  }
  entries.push({
    id,
    author: job.createdBy,
    sourceBranch: sourceBranch(job),
    requester: input.requester,
    reviewedAt: Number(review.finishedAt),
    review: review.id,
    head: job.metadata.commit,
    depends,
    priority: input.priority ?? previous?.priority ?? 0,
    state: 'waiting',
  });
}
/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Project queue
 * @param {z.infer<typeof controls>} input - Decision
 * @param {string} actor - Owner */
async function recordLand(ctx, lane, input, actor) {
  const { action, id } = input;
  if (action === 'approve' || action === 'grant') {
    const requester =
      lane.entries.find(e => e.id === id)?.requester ?? 'merge-queue';
    const approval = await ctx.services.approvals.create(
      {
        kind: 'land',
        summary: `Land ${input.candidate ?? 'reviewed work'} on ${lane.name}/${lane.base}`,
        requestedBy: requester,
        detail: { ...input, queue: lane.key },
        jobId: action === 'approve' ? id : undefined,
      },
      { system: true }
    );
    await ctx.services.approvals.decide(approval.id, {
      approve: true,
      by: actor,
      via: 'merge-queue',
      roles: ['owner'],
    });
  }
}
/** @param {Entry[]} entries - Queue
 * @param {string} id - Reviewed job */
function forgetRemoval(entries, id) {
  const index = entries.findIndex(e => e.id === id && e.state === 'removed');
  if (index >= 0) {
    entries.splice(index, 1);
  }
}
/** @param {Entry} e - Waiting work */
const retried = e => Boolean(e.attempt) && (e.rebases ?? 0) < 2;

/** Preserve a retried entry's place ahead of new work, unless the target
 * moved under it repeatedly and it already yielded that place.
 * @param {Entry[]} entries - Queue in arrival order */
function sortEntries(entries) {
  entries.sort((a, b) => {
    if (a.state === 'waiting' && b.state === 'waiting') {
      return Number(retried(b)) - Number(retried(a)) || b.priority - a.priority;
    }
    return Number(a.state === 'waiting') - Number(b.state === 'waiting');
  });
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Target project
 * @param {Lane} old - Snapshot before verification
 * @param {{input:z.infer<typeof controls>,actor:string}} decision - Owner decision */
async function resolveOutcome(ctx, p, old, { input, actor }) {
  const lane = structuredClone(old);
  const entry = lane.entries.find(e => e.id === input.id);
  if (
    !entry ||
    !needsReconciliation(entry) ||
    (input.action === 'reconcile' && !input.outcome) ||
    !input.candidate ||
    entry.candidate !== input.candidate
  ) {
    throw conflict('Expected an ambiguous landing and its exact candidate');
  }
  const inspection = await inspectCandidate(ctx, p, lane, entry);
  if (input.action === 'inspect') {
    return inspection;
  }
  const { tip, outcome } = inspection;
  if (input.outcome !== outcome) {
    throw conflict('Remote history contradicts the selected outcome');
  }
  if (outcome !== 'not-landed') {
    entry.state = 'landed';
    entry.observedBase = tip;
    delete entry.reason;
  } else {
    lane.entries[lane.entries.indexOf(entry)] = waitingEntry(entry);
    sortEntries(lane.entries);
  }
  const key = await saveOutcome(ctx, old, lane, {
    entry,
    operator: actor,
    observedBase: tip,
    outcome,
  });
  await deliver(ctx, key);
}

/** @param {Lane} old - Stored queue
 * @param {z.infer<typeof controls>} input - Requested operation
 * @param {string} id - Resolved job or project
 * @param {boolean} owner - Privileged caller */
function authorize(old, input, id, owner) {
  const { action } = input;
  if (
    action !== 'reconcile' &&
    action !== 'inspect' &&
    old.entries.some(
      e =>
        needsReconciliation(e) &&
        (action === 'resume' || e.id === id || e.id === input.id)
    )
  ) {
    throw conflict('Entry needs reconciliation');
  }
  if (!owner && !publicActions.has(action)) {
    throw forbidden('Owner approval required');
  }
}
