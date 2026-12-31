import { z } from 'zod';

import { listed } from '#access/sensitive.mjs';
import { baseBranch } from '#config/sections/merge-queue.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { startedByItself } from '#services/queue/self-started.mjs';
import { branchWarning } from '#services/work-base.mjs';

import { contributors } from '../contributors.mjs';
import { saveControl } from './adoption.mjs';
import {
  holdsRight,
  landingRight,
  namesOf,
  NEEDS_OWNER,
  turnedDownBy,
} from './approvals.mjs';
import { settleBatches } from './batch.mjs';
import { dropGrant } from './declined.mjs';
import { dropLooks } from './drop-looks.mjs';
import {
  assertIdle,
  edit,
  needsReconciliation,
  sortEntries,
} from './edit-entry.mjs';
import { addReviewed, forgetRemoval } from './enrollment-commands.mjs';
import { forgetApprovals } from './entry-approvals.mjs';
import { rejectDuplicate } from './equivalence.mjs';
import {
  changeFailed,
  coversFailed,
  previewFailed,
} from './failed-entries.mjs';
import { fixLineage } from './fix-lineage.mjs';
import { fix } from './integration-fix.mjs';
import { approve, ownApproval, recordLand } from './landing-approval.mjs';
import { enrollmentTarget, laneBases, policyFor } from './policy.mjs';
import { resolveOutcome } from './reconcile.mjs';
import { revoke } from './revocation.mjs';
import { setAutomatic } from './rules.mjs';
import { forgetTurnedDown, grantStanding } from './standing-grant.mjs';
import { readLane, readWorkLane, reviewed } from './state.mjs';

/** @import { QueueControl, Enrollment, Entry, Lane } from './types.d.ts' */
/** @import { Project, Job } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** The person and token behind a command, for the audit log.
 * @typedef {{actorPersonId?:string|null,tokenId?:string}} Behind */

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

const outcomeActions = new Set(['inspect', 'reconcile']);
const stops = new Set(['pause', 'revoke']);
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
  confirmBase: z.boolean().optional(),
  priority: z.number().int().min(-1000).max(1000).optional(),
  depends: z.array(z.string().min(1).max(100)).max(50).optional(),
  scope: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  includeWaiting: z.boolean().optional(),
  previewFailed: z.literal(true).optional(),
  failedIds: z.array(z.string().min(1).max(100)).optional(),
  reviewKeys: z.array(z.string().regex(/^[a-f0-9]{64}$/)).optional(),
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
 * @param {{job:Job,input:z.infer<typeof controls> & {enrollment?:Enrollment},actor:string,owner:boolean,behind?:Behind}} command - What to add, and who asks */
async function add(ctx, p, lane, { job, input, actor, owner, behind }) {
  const { entries } = lane;
  const review = await reviewed(ctx, p, job, input.enrollment);
  if (owner) {
    forgetRemoval(entries, job.id);
  }
  const named = { id: job.id, author: job.createdBy, requester: actor };
  const people = await contributors(ctx, lane, named, behind?.tokenId);
  const mergeFix = await fixLineage(ctx.services.jobs.get, job, review);
  const marks = {
    ciRepairWork: Boolean(job.metadata.ciRepairWork) || undefined,
    selfStarted: startedByItself(job) || undefined,
  };
  const added = { ...input, requester: actor, people, mergeFix, ...marks };
  addReviewed(entries, job, review, added);
  await rejectDuplicate(ctx, p, lane, job);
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
  if (action === 'grant') {
    const { hours, scope, includeWaiting, reviewKeys } = input;
    const given = { actor, hours, scope, includeWaiting, reviewKeys, passkey };
    await grantStanding(ctx, p, lane, given);
  } else if (switches.has(action)) {
    // Work must not start landing on a branch nobody switched on. With one
    // queue the project setting says it, and a value here would win over it.
    // An older queue kept for its entries counts as another.
    const policy = await policyFor(ctx, p);
    if (laneBases(policy).length > 1) {
      lane.automatic = action === 'automatic';
    } else {
      delete lane.automatic;
    }
  } else {
    lane.paused = action === 'pause';
    delete lane.stoppedItself;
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
  const { vetoes, latest } = await turnedDownBy(ctx, lane, entry);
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
    dropGrant(lane, ctx.clock.now(), { why: 'rejection', by: actor });
  }
  // Safe beside an answer given now: only those read above are lifted, each up
  // to its own time, so a newer one holds.
  entry.lifted = { ...entry.lifted, ...latest };
  delete entry.decisionRef;
  forgetTurnedDown(entry);
}
/** Without a branch, a stop would end one queue and leave the others landing.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Repository
 * @param {z.infer<typeof controls>} input - Command */
async function assertNamesQueue(ctx, p, { action, base }) {
  if (!stops.has(action) || base !== undefined) {
    return;
  }
  const policy = await policyFor(ctx, p);
  const addresses = laneBases(policy);
  if (addresses.length > 1) {
    throw conflict(
      `This project has several merge queues (${addresses.join(', ')}). Specify the target branch with --base.`
    );
  }
}
/** Resolve an add again at pickup, including a retry from an older leader.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Repository
 * @param {string} id - Latest work
 * @param {z.infer<typeof controls> & {enrollment?:Enrollment}} input - Command
 * @returns {Promise<Lane>} Queue for the validated command */
async function commandLane(ctx, p, id, input) {
  await assertNamesQueue(ctx, p, input);
  if (input.action !== 'add') {
    return projectActions.has(input.action)
      ? readLane(ctx, p, input.base)
      : readWorkLane(ctx, p, id, input.base);
  }
  const target = await enrollmentTarget(ctx, p, id);
  const { builtFor, policy } = target;
  if (input.enrollment) {
    if (!target.address) {
      if (!policy.enabled || p.sourceKind !== 'git' || !p.pushBranches) {
        throw conflict(
          'Enable the Git merge queue and branch pushes and choose a configured base'
        );
      }
      throw conflict(target.reason ?? 'Choose a configured base');
    }
    return readLane(ctx, p, target.address, input.enrollment);
  }
  const lane = await readLane(ctx, p, input.base ?? target.address);
  const warning = branchWarning(builtFor, lane.base);
  if (warning && !(input.base && input.confirmBase)) {
    throw conflict(
      `${warning} To add it anyway, specify the target branch and set confirmBase to true (--confirm-base).`
    );
  }
  return lane;
}
/** @param {ModuleContext} ctx - Daemon
 * @param {z.infer<typeof controls> & {enrollment?:Enrollment,batch?:{id:string,requested:number},behind?:Behind,passkey?:string}} command - Validated command, with the person and token behind it for the audit log and the passkey that confirmed it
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
  const { projects } = ctx.services;
  const job = await resolveWork(ctx, input);
  const id = job?.id ?? input.id;
  const p = await projects.get(job?.projectId ?? id);
  const old = await commandLane(ctx, p, id, input);
  authorize(old, input, id, owner);
  if (action === 'revoke') {
    return revoke(ctx, p, old, { input, actor, behind });
  }
  assertIdle(old.entries);
  if (outcomeActions.has(action)) {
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
    await fix(ctx, lane, job, { actor, project: p });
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
  await persistControl(
    ctx,
    p,
    { old, lane },
    { input, actor, own, id, behind }
  );
}

/**
 * @param {ModuleContext} ctx - Daemon
 * @param {z.infer<typeof controls>} input - Failed-entry command to preview
 * @param {boolean} owner - Owner session or local socket
 * @returns {ReturnType<typeof previewFailed>} Entries eligible for the command
 */
export async function inspectFailed(ctx, input, owner) {
  if (!coversFailed(input.action)) {
    throw conflict(
      'A failed-entry preview applies only to bulk retry or removal'
    );
  }
  const project = await ctx.services.projects.get(input.id);
  const lane = await readLane(ctx, project, input.base);
  authorize(lane, input, input.id, owner);
  assertIdle(lane.entries);
  return previewFailed(ctx, project, lane, input.action === 'retry-failed');
}

/** Keep the change and its audit record together. If a pass saved the queue in
 * between, neither the setting nor the record must change either.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Queue project
 * @param {{old:Lane,lane:Lane}} change - Before and after
 * @param {Omit<QueueControl,'input'> & {input:z.infer<typeof controls> & {enrollment?:Enrollment},own:boolean,id:string,behind?:Behind}} command - Authorized edit, and whether they approved work they had a part in */
async function persistControl(
  ctx,
  p,
  { old, lane },
  { input, actor, own, id, behind }
) {
  const { action } = input;
  const { audit, kv } = ctx.services;
  await kv.transaction(async () => {
    await recordLand(ctx, lane, input, actor);
    if (input.enrollment?.autopilot) {
      await ctx.services.reviews.finishEnrollment(input.enrollment);
    }
    await saveControl(ctx, p, { old, lane, action });
    if (switches.has(action) && lane.automatic === undefined) {
      await setAutomatic(ctx, p, action === 'automatic', true);
    }
    await audit.record({
      actor,
      ...behind,
      via: 'merge-queue',
      action: `merge.${action}`,
      target: id,
      data: {
        ...input,
        ...ownApproval(own),
        ...(action === 'grant' && {
          grant: { ...lane.grant, passkey: undefined },
        }),
      },
    });
  });
  await dropLooks(ctx, old, lane);
}

/** @param {Lane} old - Stored queue
 * @param {z.infer<typeof controls>} input - Requested operation
 * @param {string} id - Resolved job or project
 * @param {boolean} owner - Privileged caller */
function authorize(old, input, id, owner) {
  const { action } = input;
  if (input.failedIds && !coversFailed(action)) {
    throw conflict(
      'Confirmed failed entries apply only to bulk retry or removal'
    );
  }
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
