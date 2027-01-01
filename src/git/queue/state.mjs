import { z } from 'zod';

import { conflict } from '#core/errors.mjs';
import {
  enrollOnApproval,
  policyFor as reviewPolicyFor,
} from '#services/review/policy.mjs';

import {
  incidents,
  joined,
  recordRetirement,
  resolveApproval,
} from './alerts.mjs';
import { checkIncident } from './check-incidents.mjs';
import { MERGE_QUEUE_ACTOR, QUEUE_NAMESPACE } from './constants.mjs';
import { sendDigest, stamp, stampLandings, tally } from './digest.mjs';
import { missingOrConflict } from './errors.mjs';
import { dismiss } from './gate-workers.mjs';
import {
  acceptsEnrollment,
  digest,
  laneBases,
  laneFor,
  laneKey,
  policyFor,
} from './policy.mjs';
import { acceptedFindings, approves } from './review-approval.mjs';
import { group } from './summary.mjs';
import { settingsChanged, settleGrantEnd, underTerms } from './terms.mjs';

/** @import { Project, Job } from '#services/types.d.ts' */
/** @import { LaneContext, QueueSettingsContext } from './types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Lane, Entry, Enrollment } from './types.d.ts' */

/** A failed entry keeps its workers as evidence until someone retries it.
 * @param {Entry[]} entries - Queue
 * @returns {string[]} Integrations, checks and conflict repairs that still count */
const workersOf = entries =>
  entries
    .flatMap(e =>
      group(e) === 'Retired'
        ? []
        : [e.integration, ...(e.checks ?? []), e.repair?.active]
    )
    .filter(id => id !== undefined);

/** @param {LaneContext} ctx - Daemon
 * @param {Lane[]} old - Stored queues
 * @param {Lane} next - Queue that replaces them */
export async function dismissWorkers(ctx, old, next) {
  const needed = new Set(workersOf(next.entries));
  for (const id of new Set(workersOf(old.flatMap(lane => lane.entries)))) {
    if (!needed.has(id)) {
      await dismiss(ctx, id, 'The merge queue no longer needs this job');
    }
  }
}

/** @param {Lane} lane - Queue
 * @returns {Set<string>} Landing requests about its current candidates */
export const requestsOf = ({ entries }) =>
  new Set(
    entries.flatMap(e =>
      group(e) === 'Retired' || !e.decisionRef ? [] : [e.decisionRef]
    )
  );

/** A request about an earlier candidate can only be refused, so it must not
 * stay open with a link to that candidate.
 * @param {LaneContext} ctx - Daemon
 * @param {Set<string>} refs - Requests that no entry needs */
export async function withdrawRequests({ services: { approvals } }, refs) {
  for (const ref of refs) {
    try {
      const { state } = await approvals.get(ref);
      if (state === 'pending') {
        await approvals.cancel(ref, MERGE_QUEUE_ACTOR);
      }
    } catch (error) {
      // Someone answered it in the meantime, or its record is gone.
      if (!missingOrConflict(error)) {
        throw error;
      }
    }
  }
}

/** Resolve the lane under the same policy for owner decisions and queue requests.
 * @param {QueueSettingsContext} ctx - Queue settings and storage
 * @param {Project} p - Project
 * @param {string} [target] - Requested branch
 * @param {Pick<Enrollment, 'autopilot'>} [enrollment] - Automatic enrollment request
 * @returns {Promise<Lane>} Current queue
 */
export async function readLane(ctx, p, target, enrollment) {
  const { lane } = await laneWithPolicy(ctx, p, target, enrollment);
  return lane;
}

/** Resolve an omitted branch from the job's active queue entries.
 * @param {Parameters<typeof readLane>[0]} ctx - Queue settings and storage
 * @param {Project} p - Project
 * @param {string} id - Work
 * @param {string} [target] - Explicit branch
 * @returns {Promise<Lane>} The matched queue */
export async function readWorkLane(ctx, p, id, target) {
  if (target !== undefined) {
    return readLane(ctx, p, target);
  }
  const policy = await policyFor(ctx, p);
  const matches = [];
  for (const base of laneBases(policy)) {
    /** @type {Lane|undefined} */
    const lane = await ctx.services.kv.get(QUEUE_NAMESPACE, laneKey(p, base));
    if (
      lane?.entries.some(entry => entry.id === id && group(entry) !== 'Retired')
    ) {
      matches.push(base);
    }
  }
  if (matches.length > 1) {
    throw conflict(
      'This job is in several merge queues. Specify the target branch with --base.'
    );
  }
  return readLane(ctx, p, matches[0]);
}

/** Keep the rules shown in a confirmation and its digest from the same read.
 * @param {QueueSettingsContext} ctx - Settings and storage
 * @param {Project} p - Git project
 * @param {string} [target] - Requested branch
 * @param {Pick<Enrollment,'autopilot'>} [enrollment] - Automatic enrollment request
 * @returns {Promise<{lane:Lane,policy:Awaited<ReturnType<typeof laneFor>>['policy'],basis:Record<string,string>}>} Queue, the policy that gave it its terms and the parts a grant records */
export async function laneWithPolicy(ctx, p, target, enrollment) {
  const { key, terms, base, policy, basis } = await laneFor(ctx, p, target);
  const stored = await ctx.services.kv.get(QUEUE_NAMESPACE, key);
  const lane = stored && underTerms(stored, terms);
  if (enrollment && !acceptsEnrollment(p, policy, lane, enrollment.autopilot)) {
    throw conflict('Enable automatic enrollment for this merge queue');
  }
  return {
    policy,
    basis,
    lane: lane ?? {
      project: p.id,
      name: p.name,
      base,
      key,
      terms,
      paused: false,
      entries: [],
    },
  };
}
/** @param {Entry} [e] - Queue entry
 * @returns {string|undefined} The request that still waits for its approval */
const asking = e =>
  e?.state === 'needs decision' && !e.approved ? e.decisionRef : undefined;

/** Someone approved the work in the queue itself, or its candidate is gone. The
 * request about it would only offer an answer that fails.
 * @param {LaneContext} ctx - Daemon
 * @param {Lane} old - Stored queue
 * @param {Lane} next - Queue that replaces it */
const closeRequests = async ({ services: { approvals } }, old, next) => {
  const rows = new Map(next.entries.map(e => [e.id, e]));
  for (const before of old.entries) {
    const ref = asking(before);
    const e = rows.get(before.id);
    if (!ref || asking(e) === ref) {
      continue;
    }
    try {
      const { state } = await approvals.get(ref);
      if (state !== 'pending') {
        continue;
      }
      await approvals.cancel(ref, MERGE_QUEUE_ACTOR);
      if (e?.decisionRef === ref) {
        delete e.decisionRef;
      }
    } catch (error) {
      // Someone answered or deleted it in the meantime.
      if (!missingOrConflict(error)) {
        throw error;
      }
    }
  }
};

/** @param {LaneContext} ctx - Daemon
 * @param {Lane} old - Snapshot
 * @param {Lane} next - Updated copy, which may hold newly reviewed work */
async function recordArrivals(ctx, old, next) {
  const existing = new Map(old.entries.map(e => [e.id, e.review]));
  for (const entry of next.entries) {
    if (entry.state === 'landed-equivalent' && !existing.has(entry.id)) {
      await recordRetirement(ctx, next, entry);
      await resolveApproval(ctx, next, entry);
    } else if (existing.get(entry.id) !== entry.review) {
      await joined(ctx, entry);
    }
  }
}

/** @param {LaneContext} ctx - Daemon
 * @param {Lane} old - Snapshot
 * @param {Lane} next - Updated copy */
export async function saveLane(ctx, old, next) {
  const { kv } = ctx.services;
  const stored = await kv.get(QUEUE_NAMESPACE, old.key);
  const seen = stored && underTerms(stored, old.terms);
  if (
    (seen && JSON.stringify(old) !== JSON.stringify(seen)) ||
    (!seen && old.entries.length)
  ) {
    throw conflict('Queue changed');
  }
  if (stored?.grant && stored.terms !== old.terms) {
    // A grant ends with its settings. This one can be for the new settings,
    // given while the caller still worked under the old ones.
    const stale = await settingsChanged(ctx, old);
    if (stale) {
      throw conflict('Queue changed');
    }
  }
  await settleGrantEnd(ctx, next);
  const now = ctx.clock.now();
  stampLandings(old, next, now);
  stamp(next, now);
  tally(old, next, now);
  await kv.transaction(async () => {
    await incidents(ctx, old, next);
    await checkIncident(ctx, (stored ?? old).entries, next);
    await sendDigest(ctx, old, next);
    await closeRequests(ctx, stored ?? old, next);
    await recordArrivals(ctx, old, next);
    const saved = await kv.compareAndSet(
      QUEUE_NAMESPACE,
      old.key,
      stored,
      next
    );
    if (!saved) {
      throw conflict('Queue changed');
    }
    await dismissWorkers(ctx, [stored ?? old], next);
    const replaced = new Set(
      old.entries.filter(e => e.state === 'superseded').map(e => e.id)
    );
    for (const e of next.entries) {
      if (e.state === 'superseded' && !replaced.has(e.id)) {
        await ctx.services.queue.cancelReviews(next.project, e.id, e.head);
      }
    }
    await withdrawRequests(
      ctx,
      requestsOf(stored ?? old).difference(requestsOf(next))
    );
    // The project decides who may hear of it.
    await ctx.services.eventsLog.append('merge.updated', {
      subject: { kind: 'project', id: next.project },
    });
  });
}

/** Reading a queue already shows it as the current settings leave it. Saving
 * that also stops the workers of the old ones.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue as read
 * @returns {Promise<Lane>} Stored queue */
export async function saveTerms(ctx, lane) {
  const stored = await ctx.services.kv.get(QUEUE_NAMESPACE, lane.key);
  if (!stored || stored.terms === lane.terms) {
    return lane;
  }
  const next = structuredClone(lane);
  await saveLane(ctx, lane, next);
  return next;
}
/** The branch holding the reviewed head. A recovery push can leave the branch
 * the executor recorded behind.
 * @param {Job} job - Reviewed work
 * @returns {string | undefined}
 * Undefined when neither the job nor the recovery metadata names a branch.
 */
export const sourceBranch = job =>
  job.branch ?? job.metadata.mergeBranch ?? undefined;

/** Require a published head on the current round before accepting it for landing.
 * @param {Project} p - Target
 * @param {Job} job - Source job
 * @param {(job: Job) => Promise<Job>} latestRound - Look up the current round
 * @returns {Promise<Record<string, any>>}
 * The validated result metadata for the published head.
 */
export async function landingHead(p, job, latestRound) {
  const m = job.metadata;
  if (
    job.projectId !== p.id ||
    job.kind !== 'agent' ||
    job.state !== 'succeeded'
  ) {
    throw conflict(
      `Expected successful work in this project. Check job ${job.id} (${job.kind}, ${job.state}).`
    );
  }
  if (m.pushed !== true) {
    throw conflict(
      `Expected pushed work from this remote. Check the push result for ${job.id}.`
    );
  }
  if (
    !z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .safeParse(m.commit).success
  ) {
    throw conflict(
      `Missing or invalid pushed commit for ${job.id}. Check the job result.`
    );
  }
  if (m.mergeSource !== digest(p.source)) {
    throw conflict(
      `Cannot verify the remote for ${job.id}. Check the project's Git source and run the job again.`
    );
  }
  const latest = await latestRound(job);
  if (latest.id !== job.id) {
    throw conflict('Superseded by another fix round');
  }
  return m;
}
/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Project
 * @param {Job} job - Latest work
 * @param {Enrollment} [expected] - Approval that triggered automatic enrollment
 * @returns {Promise<Job>} The approval matched to the expected published head.
 */
export async function reviewed(ctx, p, job, expected) {
  await landingHead(p, job, ctx.services.jobs.latestRound);
  return currentApproval(ctx, p, job, expected);
}

/** The approval of one head, even if later work continues its branch.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Project
 * @param {Job} job - Reviewed work
 * @param {Enrollment} [expected] - Approval that triggered automatic enrollment
 * @returns {Promise<Job>}
 * The matching review with its verdict and pinned commit.
 */
export async function currentApproval(ctx, p, job, expected) {
  const m = job.metadata;
  const review = await ctx.services.jobs.latestReview(job.id);
  if (!review || review.projectId !== p.id || review.mode !== 'ro') {
    throw conflict('Missing read-only review');
  }
  const accepted = await ownerDecision(
    ctx,
    job,
    review,
    expected?.autopilot ? p : undefined
  );
  if (!approves(review, m, accepted)) {
    throw conflict('Latest review must approve this exact head');
  }
  if (expected) {
    checkEnrollment(expected, job, review);
  }
  return review;
}

/** @param {Enrollment} expected - Persisted request
 * @param {Job} job - Latest work
 * @param {Job} review - Latest approval */
function checkEnrollment(expected, job, review) {
  if (
    job.id !== expected.id ||
    job.projectId !== expected.project ||
    job.metadata.commit !== expected.head ||
    review.id !== expected.review
  ) {
    throw conflict('Superseded review enrollment');
  }
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Job} job - Work
 * @param {Job} review - Latest attempt
 * @param {Project} [enrolling] - Automatic enrollment request for this project
 * @returns {Promise<boolean>} Whether an owner accepted this review's findings */
async function ownerDecision(ctx, job, review, enrolling) {
  const m = job.metadata;
  let root = job;
  if (job.autopilot && job.autopilot.root !== job.id) {
    root = await ctx.services.jobs.get(job.autopilot.root);
    if (
      job.createdBy === 'review-autopilot' &&
      (!root.metadata.baseCommit ||
        review.metadata.reviewBase !== root.metadata.baseCommit)
    ) {
      throw conflict(
        'Review the complete fix from the original base before landing'
      );
    }
  }
  const pilot = root.autopilot;
  if (!pilot) {
    return false;
  }
  const fresh = await ctx.services.reviews.freshAfterLoop(root, job, review);
  if (fresh) {
    return false;
  }
  if (pilot.status !== 'approved') {
    throw conflict(
      `The review loop is ${pilot.status}. Check the current round before adding ${job.id}.`
    );
  }
  if (
    pilot.approvedSha !== m.commit ||
    pilot.workId !== job.id ||
    pilot.reviewId !== review.id ||
    review.metadata.reviewCommit !== m.commit
  ) {
    throw conflict(
      `The loop approved a different round, review or commit. Request a fresh review of ${job.id}.`
    );
  }
  if (enrolling) {
    const policy = await reviewPolicyFor(ctx.services.settings, enrolling);
    if (!enrollOnApproval(policy, pilot.ownerDecision)) {
      throw conflict('Review approval requires manual queue enrollment');
    }
  }
  return acceptedFindings(ctx, root, job, review);
}
