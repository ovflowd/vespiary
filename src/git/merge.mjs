import { z } from 'zod';

import { baseBranch } from '#config/sections/merge-queue.mjs';
import { conflict, forbidden } from '#core/errors.mjs';

import { landingRange, settleBatches } from './batch.mjs';
import { contributors } from './contributors.mjs';
import {
  assertIdle,
  enrollmentOptions,
  edit,
  needsReconciliation,
  sortEntries,
} from './edit-entry.mjs';
import { effortsOf } from './entry-work.mjs';
import { rejectDuplicate } from './equivalence.mjs';
import { changeFailed, coversFailed } from './failed-entries.mjs';
import { assertApprover, ownApproval } from './landing-approval.mjs';
import { saveControl } from './queue-adoption.mjs';
import { leaseKey } from './queue-lease.mjs';
import {
  policyFor,
  commitRoot,
  comparison,
  projectPage,
} from './queue-policy.mjs';
import { unchanged } from './queue-retry.mjs';
import { readLane, saveLane, reviewed, sourceBranch } from './queue-state.mjs';
import { summary } from './queue-summary.mjs';
import { resolveOutcome } from './reconcile.mjs';
import { restored } from './repair-origin.mjs';
/** @import {Project, Job} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/**
 * @typedef {{project:string,id:string,head:string,review:string,autopilot?:boolean}} Enrollment
 * @typedef {{id:string,head:string,reviewedAt:number,review:string,priority:number,depends:string[],state:string,base?:string,integration?:string,baseline?:string[],checks?:string[],candidate?:string,observedBase?:string,branch?:string,reason?:string,checkedHead?:string,checkedBase?:string,results?:string[],author?:string,inFlight?:string,requester?:string,people?:string[],approved?:string,approvedBase?:string,approvedHead?:string,actor?:string,decisionRef?:string,retries?:number,fix?:string,sourceBranch?:string,reviewedBase?:string,inspected?:string,settled?:string,rebases?:number,started?:number,transportRetries?:number,credentials?:number,retryAt?:number,attempt?:number,limit?:number,account?:string,alerted?:boolean|string,cause?:string,series?:string,supersededBy?:string,history?:string[],direct?:boolean,stackedOn?:string,repair?:import("./repair.mjs").Repair,range?:{bases:string[],base?:string},unverified?:string,netRange?:boolean,reworked?:boolean,deferred?:string,repairs?:string[],batch?:import("./batch.mjs").Batch,leader?:string,solo?:boolean,gate?:import("./gate-repair.mjs").Gate,comparedAt?:number,overlap?:import('./containment.mjs').Coverage,needsPerson?:boolean,failedAt?:number,leftAt?:number,finishedAt?:number}} Entry
 * @typedef {{project:string,name:string,base:string,key:string,terms:string,paused:boolean,pauseReason?:string,automatic?:boolean,entries:Entry[],grant?:{actor:string,until:number,since:number},digest?:import('./queue-digest.mjs').Digest}} Lane
 */
export { readLane, saveLane, reviewed };

const projectActions = new Set([
  'pause',
  'resume',
  'grant',
  'revoke',
  'automatic',
  'manual',
  'retry-failed',
  'remove-failed',
]);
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
    'retry-failed',
    'remove-failed',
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
/** What an owner looks at before approving, for the entries that wait for it.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @returns {Promise<Map<string,Pick<NonNullable<import('#services/decision-types.d.ts').DecisionDetail['landing']>,'change'|'commits'>>>} Pages and commits by entry */
async function changesOf(ctx, p, lane) {
  const asking = lane.entries.filter(e => e.state === 'needs decision');
  if (!asking.length) {
    return new Map();
  }
  const page = await projectPage(ctx, p);
  return new Map(
    asking.map(e => {
      const commits = landingRange(lane, e);
      return [e.id, { commits, change: comparison(page, commits) }];
    })
  );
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
      const lease = await ctx.services.kv.get(
        'merge.leases',
        leaseKey(p.source, base)
      );
      const changes = await changesOf(ctx, p, lane);
      const efforts = await effortsOf(ctx, lane, policy);
      out.push({
        ...lane,
        digest: undefined,
        terms: undefined,
        landingLock:
          lease?.until > ctx.clock.now()
            ? {
                owner: lease.owner,
                started: lease.started,
                heartbeat: lease.heartbeat,
                until: lease.until,
              }
            : undefined,
        entries: summary(lane, ctx.clock.now()).map(e => ({
          ...e,
          unchanged: unchanged(e, policy),
          ...changes.get(e.id),
          ...efforts.get(e.id),
        })),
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
  if (!projectActions.has(action)) {
    job = await jobs.get(id);
    if (action === 'add' && !enrollment) {
      job = await jobs.latestRound(job);
    }
  }
  return job;
}
/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Its queue
 * @param {{input:z.infer<typeof controls>,actor:string}} command - Owner request */
async function configure(ctx, p, lane, { input, actor }) {
  const { action } = input;
  if (action === 'grant') {
    const { approvalMode, approvalHours } = await policyFor(ctx, p);
    if (approvalMode !== 'standing') {
      throw conflict('Select standing approval in merge queue settings first');
    }
    const since = ctx.clock.now();
    const hours = Math.min(input.hours ?? approvalHours, approvalHours);
    lane.grant = { actor, since, until: since + hours * 3600000 };
  } else if (action === 'revoke') {
    delete lane.grant;
  } else if (action === 'automatic' || action === 'manual') {
    lane.automatic = action === 'automatic';
  } else {
    lane.paused = action === 'pause';
    if (!lane.paused) {
      delete lane.pauseReason;
    }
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
      // It has to see what the target changed.
      baseRef: lane.base,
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
  let alone = false;
  if (coversFailed(action)) {
    return changeFailed(ctx, p, { old, lane }, { input, actor });
  }
  if (!job) {
    await configure(ctx, p, lane, { input, actor });
  } else if (action === 'fix') {
    await fix(ctx, lane, job, actor);
  } else if (action === 'add') {
    const review = await reviewed(ctx, p, job, input.enrollment);
    if (owner) {
      forgetRemoval(entries, job.id);
    }
    const named = { id: job.id, author: job.createdBy, requester: actor };
    const people = await contributors(ctx, lane, named);
    addReviewed(entries, job, review, { ...input, requester: actor, people });
    await rejectDuplicate(ctx, p, lane, job);
  } else {
    if (action === 'retry') {
      // The next pass would retire it while its fix is still open.
      await reviewed(ctx, p, job);
    } else if (action === 'approve') {
      alone = await assertApprover(ctx, lane, id, actor);
    }
    edit(entries, input, actor);
  }
  settleBatches(lane);
  sortEntries(entries);
  await recordLand(ctx, lane, input, { actor, alone });
  await saveControl(ctx, p, { old, lane, action });
  await audit.record({
    actor,
    via: 'merge-queue',
    action: `merge.${action}`,
    target: id,
    data: { ...input, ...ownApproval(alone) },
  });
}

/** @param {Entry[]} entries - Queue
 * @param {Job} job - Reviewed work
 * @param {Job} review - Latest verdict
 * @param {z.infer<typeof controls> & {requester:string,people:string[]}} input - Ordering, and everyone who had a part in the work */
function addReviewed(entries, job, review, input) {
  const { id } = job;
  const { previous, depends } = enrollmentOptions(
    entries,
    id,
    review.id,
    input.depends
  );
  const reviewedAt = Number(review.finishedAt);
  const inherited = restored(entries, job, reviewedAt);
  if (previous) {
    entries.splice(entries.indexOf(previous), 1);
  }
  // Whoever asks an agent to fix failed work did not write that work.
  const failed = entries.find(e => e.fix === id);
  entries.push({
    id,
    author: failed?.author ?? job.createdBy,
    sourceBranch: sourceBranch(job),
    requester: input.requester,
    people: input.people,
    reviewedAt,
    review: review.id,
    head: job.metadata.commit,
    depends,
    priority: input.priority ?? previous?.priority ?? 0,
    state: 'waiting',
    ...inherited,
  });
}
/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Project queue
 * @param {z.infer<typeof controls>} input - Decision
 * @param {{actor:string,alone:boolean}} owner - Who decided, and whether nobody else could */
async function recordLand(ctx, lane, input, { actor, alone }) {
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
      onlyApprover: alone,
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
