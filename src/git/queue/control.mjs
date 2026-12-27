import { z } from 'zod';

import { listed } from '#access/sensitive.mjs';
import { baseBranch } from '#config/sections/merge-queue.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { publishableBranch } from '#services/job-branch.mjs';

import { contributors } from '../contributors.mjs';
import { saveControl } from './adoption.mjs';
import {
  holdsRight,
  landingRight,
  namesOf,
  NEEDS_OWNER,
  settle,
  turnedDownBy,
} from './approvals.mjs';
import { settleBatches } from './batch.mjs';
import {
  assertIdle,
  edit,
  needsReconciliation,
  sortEntries,
} from './edit-entry.mjs';
import { addReviewed, forgetRemoval } from './enrollment-commands.mjs';
import { boundTo, forgetApprovals } from './entry-approvals.mjs';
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
import { grantStanding, TURNED_DOWN } from './standing-grant.mjs';
import { readLane, reviewed } from './state.mjs';

/** @import { QueueControl, Enrollment, Entry, Lane } from './types.d.ts' */
/** @import { Project, Job } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/** The commands about a whole project, whose `id` names it. */
export const projectActions = new Set([
  'pause',
  'resume',
  'grant',
  'revoke',
  'automatic',
  'manual',
  'retry-failed',
  'remove-failed',
]);
/** What whoever steers may do, besides owners. */
export const publicActions = new Set([
  'add',
  'up',
  'down',
  'priority',
  'remove',
]);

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
    'withdraw-rejection',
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

/** Queue reviewed work.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Its project
 * @param {Lane} lane - Project queue
 * @param {{job:Job,input:z.infer<typeof controls> & {enrollment?:Enrollment},actor:string,owner:boolean,behind?:{tokenId?:string}}} command - What to add, and who asks */
async function add(ctx, p, lane, { job, input, actor, owner, behind }) {
  const { entries } = lane;
  const review = await reviewed(ctx, p, job, input.enrollment);
  if (owner) {
    forgetRemoval(entries, job.id);
  }
  const named = { id: job.id, author: job.createdBy, requester: actor };
  const people = await contributors(ctx, lane, named, behind?.tokenId);
  addReviewed(entries, job, review, { ...input, requester: actor, people });
  await rejectDuplicate(ctx, p, lane, job);
}
/** Add the caller's approval, and mark the entry once there are enough.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Project queue
 * @param {z.infer<typeof controls>} input - What to approve
 * @param {{by:string,at:number,passkey?:string}} caller - Who, when and with which passkey
 * @returns {Promise<boolean>} Whether they had a part in the work */
async function approve(ctx, lane, input, caller) {
  const own = await assertApprover(ctx, lane, input.id, caller.by);
  const entry = /** @type {Entry} */ (
    lane.entries.find(e => e.id === input.id)
  );
  const bound = entry ? boundTo(lane, entry) : {};
  edit(lane.entries, input, { ...caller, ...bound });
  const enough = await settle(ctx, lane, entry);
  if (enough) {
    entry.state = 'approved';
  }
  return own;
}
/** @param {ModuleContext} ctx - Daemon
 * @param {z.infer<typeof controls> & {enrollment?:Enrollment}} input - Command
 * @returns {Promise<Job | null>}
 * The job whose published work can be used for the queue operation.
 */
const resolveWork = async (ctx, { action, id, enrollment }) => {
  const { jobs } = ctx.services;
  let job = null;
  if (!projectActions.has(action)) {
    job = await jobs.get(id);
    if (action === 'add' && !enrollment) {
      job = await jobs.latestRound(job);
    }
  }
  return job;
};
/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Its queue
 * @param {QueueControl & {passkey?:string}} command - Owner request */
const configure = async (ctx, p, lane, { input, actor, passkey }) => {
  const { action } = input;
  const { bases } = await policyFor(ctx, p);
  if (action === 'grant') {
    const { hours } = input;
    await grantStanding(ctx, p, lane, { actor, hours, passkey });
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
};
/** An owner takes back every rejection of an entry, so it can be approved.
 * What those who said no had approved before, standing or not, stays gone. An
 * older round cannot speak for a newer one, so only work that waits for a
 * decision takes this. Another person's rejection is taken back only by someone
 * who may approve the work.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Project queue
 * @param {string} id - Turned down work
 * @param {string} actor - Owner */
async function withdrawRejection(ctx, lane, id, actor) {
  const held = await holdsRight(ctx, lane, actor);
  if (!held) {
    throw forbidden(NEEDS_OWNER);
  }
  const entry = lane.entries.find(e => e.id === id);
  if (entry?.state !== 'needs decision') {
    throw conflict(
      'Only work waiting for a decision can have its rejection withdrawn'
    );
  }
  const { vetoes } = await turnedDownBy(ctx, lane, entry);
  const others = vetoes.filter(by => by !== actor);
  if (others.length) {
    const { denied } = await landingRight(ctx, lane, entry, actor);
    if (denied) {
      const names = await namesOf(ctx, others);
      throw forbidden(`${listed(names)} turned this down. ${denied}`);
    }
  }
  const rounds = lane.entries.filter(
    row => row === entry || (row.series && row.series === entry.series)
  );
  for (const row of rounds) {
    forgetApprovals(row, vetoes);
  }
  if (vetoes.includes(String(lane.grant?.actor))) {
    delete lane.grant;
  }
  entry.lifted = { ...entry.lifted, '*': ctx.clock.now() };
  delete entry.decisionRef;
  if (entry.reason === TURNED_DOWN) {
    delete entry.reason;
    delete entry.unproven;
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
  const next = `${root}-r${round}`;
  const child = await ctx.services.queue.enqueue(
    {
      project: job.projectId,
      parentId: job.id,
      title: `Fix integration of ${job.id}`,
      prompt: `Resolve the integration failure of ${job.id}. See integration job ${e.integration ?? 'unavailable'} and check jobs ${e.checks?.join(', ') ?? 'unavailable'}. Preserve the original change and leave a fix for review.`,
      mode: 'rw',
      // It has to see what the target changed.
      baseRef: lane.base,
      branch: publishableBranch(job.id, next, next) ? next : null,
    },
    { by: actor }
  );
  e.fix = child.id;
}
/** @param {ModuleContext} ctx - Daemon
 * @param {z.infer<typeof controls> & {enrollment?:Enrollment,batch?:{id:string,requested:number},behind?:{actorPersonId?:string|null,tokenId?:string},passkey?:string}} command - Validated command, with the person and token behind it for the audit log and the passkey that confirmed it
 * @param {string} actor - Caller
 * @param {boolean} owner - Owner session or local socket
 * @returns {Promise<void | { tip: string; outcome: string; explanation: string; }>}
 * The outcome of reconciliation or the requested change to failed work.
 */
export async function control(
  ctx,
  { behind, passkey, ...input },
  actor,
  owner
) {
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
  let own = false;
  if (coversFailed(action)) {
    return changeFailed(ctx, p, { old, lane }, { input, actor, behind });
  }
  if (!job) {
    await configure(ctx, p, lane, { input, actor, passkey });
  } else if (action === 'withdraw-rejection') {
    await withdrawRejection(ctx, lane, id, actor);
  } else if (action === 'fix') {
    await fix(ctx, lane, job, actor);
  } else if (action === 'add') {
    await add(ctx, p, lane, { job, input, actor, owner, behind });
  } else if (action === 'approve') {
    const caller = { by: actor, at: ctx.clock.now(), passkey };
    own = await approve(ctx, lane, input, caller);
  } else {
    if (action === 'retry') {
      // The next pass would retire it while its fix is still open.
      await reviewed(ctx, p, job);
    }
    edit(entries, input, { by: actor, at: ctx.clock.now() });
  }
  settleBatches(lane);
  sortEntries(entries);
  await recordLand(ctx, lane, input, actor);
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
      data: { ...input, ...ownApproval(own) },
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
