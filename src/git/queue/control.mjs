import { z } from 'zod';

import { baseBranch } from '#config/sections/merge-queue.mjs';
import { conflict, forbidden } from '#core/errors.mjs';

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
import { policyFor } from './policy.mjs';
import { resolveOutcome } from './reconcile.mjs';
import { setAutomatic } from './rules.mjs';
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
  const { bases } = await policyFor(ctx, p);
  if (action === 'grant') {
    await grantStanding(ctx, p, lane, { actor, hours: input.hours });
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
