import { z } from 'zod';

import { baseBranch } from '#config/sections/merge-queue.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { policyFor as reviewPolicyFor } from '#services/review/policy.mjs';

import { contributors } from '../contributors.mjs';
import { saveControl } from './adoption.mjs';
import { settleBatches } from './batch.mjs';
import {
  assertIdle,
  edit,
  needsReconciliation,
  sortEntries,
} from './edit-entry.mjs';
import { addReviewed, forgetRemoval } from './enrollment-commands.mjs';
import { rejectDuplicate } from './equivalence.mjs';
import { changeFailed, coversFailed } from './failed-entries.mjs';
import {
  assertApprover,
  ownApproval,
  recordLand,
} from './landing-approval.mjs';
import { saveControl } from './queue-adoption.mjs';
import { leaseKey } from './queue-lease.mjs';
import {
  policyFor,
  commitRoot,
  comparison,
  joinsByItself,
  projectPage,
} from './queue-policy.mjs';
import { unchanged } from './queue-retry.mjs';
import { setAutomatic } from './queue-rules.mjs';
import { readLane, saveLane, reviewed, sourceBranch } from './queue-state.mjs';
import { summary } from './queue-summary.mjs';
import { resolveOutcome } from './reconcile.mjs';
import { grantStanding } from './standing-grant.mjs';
import { readLane, reviewed } from './state.mjs';
/** @import {Project, Job} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Enrollment,Lane} from './types.d.ts' */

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
/** They change a setting of the project, not the queue. */
const switches = new Set(['automatic', 'manual']);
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
    const review = await reviewPolicyFor(ctx.services.settings, p);
    const automatic =
      joinsByItself(p, policy, review.enabled) &&
      (review.autoQueue || !review.enabled);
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
        // Approved work only joins the first branch by itself.
        automatic:
          base === policy.bases[0] ? (lane.automatic ?? automatic) : undefined,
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
  const { approvalMode, approvalHours, bases } = await policyFor(ctx, p);
  if (action === 'grant') {
    if (approvalMode !== 'standing') {
      throw conflict('Select standing approval in merge queue settings first');
    }
    const hours = Math.min(input.hours ?? approvalHours, approvalHours);
    const since = ctx.clock.now();
    lane.grant = { actor, since, until: since + hours * 3600000 };
  } else if (action === 'revoke') {
    delete lane.grant;
  } else if (switches.has(action)) {
    if (lane.base !== bases[0]) {
      throw conflict(`Approved work only joins ${bases[0]} by itself`);
    }
    // It would win over the setting if 0.3 stored one here.
    delete lane.automatic;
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
 * @param {z.infer<typeof controls> & {enrollment?:Enrollment,batch?:{id:string,requested:number},behind?:{actorPersonId?:string|null,tokenId?:string}}} command - Validated command, with the person and token behind it for the audit log
 * @param {string} actor - Caller
 * @param {boolean} owner - Owner session or local socket */
export async function control(ctx, { behind, ...input }, actor, owner) {
  const { action } = input;
  const { projects, audit, kv } = ctx.services;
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
    return changeFailed(ctx, p, { old, lane }, { input, actor, behind });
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
    const people = await contributors(ctx, lane, named, behind?.tokenId);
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
  // If a pass saved the queue in between, the setting must not change either.
  await kv.transaction(async () => {
    await saveControl(ctx, p, { old, lane, action });
    if (switches.has(action)) {
      await setAutomatic(ctx, p, action === 'automatic', true);
    }
    await audit.record({
      actor,
      ...behind,
      via: 'merge-queue',
      action: `merge.${action}`,
      target: id,
      data: { ...input, ...ownApproval(alone) },
    });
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
