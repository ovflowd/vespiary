import { z } from 'zod';

import { conflict } from '#core/errors.mjs';
import { canShipAfterTriage } from '#services/review/convergence.mjs';
import {
  enrollOnApproval,
  policyFor as reviewPolicyFor,
} from '#services/review/policy.mjs';

import { incidents } from './queue-alerts.mjs';
import { digest, laneFor } from './queue-policy.mjs';
/** @import {Project, Job, Services} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Lane,Enrollment} from './merge.mjs' */
const ns = 'merge.queue';
/** Resolve the lane under the same policy for owner decisions and queue requests.
 * @param {{services: Pick<Services, 'settings'|'kv'>}} ctx - Queue settings and storage
 * @param {Project} p - Project
 * @param {string} [target] - Requested branch
 * @param {Pick<Enrollment, 'autopilot'>} [enrollment] - Automatic enrollment request
 * @returns {Promise<Lane>} Current queue
 */
export async function readLane(ctx, p, target, enrollment) {
  const { key, base, policy } = await laneFor(ctx, p, target);
  const lane = await ctx.services.kv.get(ns, key);
  if (enrollment) {
    const overrides = /** @type {{queueReviewedWork?:boolean}|undefined} */ (
      p.providerOverrides.mergeQueue
    );
    const requested =
      enrollment.autopilot && overrides?.queueReviewedWork !== false;
    const automatic =
      lane?.automatic ?? (requested || policy.queueReviewedWork);
    if (!automatic) {
      throw conflict('Enable automatic enrollment for this merge queue');
    }
  }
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
  await kv.transaction(async () => {
    await incidents(ctx, old, next);
    const saved = await kv.compareAndSet(ns, old.key, stored, next);
    if (!saved) {
      throw conflict('Queue changed');
    }
  });
}
/** Require a published head on the current round before accepting it for landing.
 * @param {Project} p - Target
 * @param {Job} job - Source job
 * @param {(job: Job) => Promise<Job>} latestRound - Look up the current round */
export async function landingHead(p, job, latestRound) {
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
  const latest = await latestRound(job);
  if (latest.id !== job.id) {
    throw conflict('Superseded by another fix round');
  }
  return m;
}
/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Project
 * @param {Job} job - Latest work
 * @param {Enrollment} [expected] - Approval that triggered automatic enrollment */
export async function reviewed(ctx, p, job, expected) {
  const m = await landingHead(p, job, ctx.services.jobs.latestRound);
  const review = await ctx.services.jobs.latestReview(job.id);
  if (!review || review.projectId !== p.id || review.mode !== 'ro') {
    throw conflict('Missing read-only review');
  }
  const owner = await ownerDecision(
    ctx,
    job,
    review,
    expected?.autopilot ? p : undefined
  );
  if (!owner && !approves(review, m)) {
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
 * @param {Project} [enrolling] - Automatic enrollment request for this project */
async function ownerDecision(ctx, job, review, enrolling) {
  const m = job.metadata;
  let root = job;
  if (job.autopilot && job.autopilot.root !== job.id) {
    root = await ctx.services.jobs.get(job.autopilot.root);
  }
  const pilot = root.autopilot;
  if (!pilot) {
    return;
  }
  const fresh = await ctx.services.reviews.freshAfterLoop(root, job, review);
  if (fresh) {
    return;
  }
  if (
    pilot.status !== 'approved' ||
    pilot.approvedSha !== m.commit ||
    pilot.workId !== job.id ||
    pilot.reviewId !== review.id ||
    review.metadata.reviewCommit !== m.commit
  ) {
    throw conflict('Review loop has no current approval for this head');
  }
  if (enrolling) {
    const policy = await reviewPolicyFor(ctx.services.settings, enrolling);
    if (!enrollOnApproval(policy, pilot.ownerDecision)) {
      throw conflict('Review approval requires manual queue enrollment');
    }
  }
  return daemonDecision(pilot, job, review) ?? pilot.ownerDecision;
}

/** @param {NonNullable<Job['autopilot']>} pilot - Series decision
 * @param {Job} job - Work
 * @param {Job} review - Latest pinned reviewer */
function daemonDecision(pilot, job, review) {
  const round = pilot.history?.at(-1);
  if (
    pilot.policy !== 'converge' ||
    round?.policy !== 'converge' ||
    round.reviewId !== review.id ||
    round.workId !== job.id ||
    round.reviewedSha !== job.metadata.commit ||
    review.state !== 'succeeded' ||
    review.metadata.baseCommit !== job.metadata.commit ||
    review.metadata.mergeSource !== job.metadata.mergeSource
  ) {
    return;
  }
  if (!round.blockers.length) {
    return review.id;
  }
  return triageApproved(pilot, round);
}

/** @param {Job} review - Latest attempt
 * @param {Job['metadata']} m - Work evidence */
function approves(review, m) {
  const pin = review.metadata.reviewCommit;
  const legacy =
    pin === undefined &&
    /^APPROVED(?:\r?\n|$)/.test(review.resultSummary ?? '');
  return (
    (legacy || pin === m.commit) &&
    review.state === 'succeeded' &&
    review.metadata.reviewBlocked !== true &&
    review.metadata.baseCommit === m.commit &&
    review.metadata.mergeSource === m.mergeSource &&
    review.metadata.verdict === 'APPROVED' &&
    review.metadata.reviewedSha === m.commit
  );
}

/** @param {NonNullable<Job['autopilot']>} pilot - Series decision
 * @param {import('#services/review/prompts.mjs').Round} round - Head reviewed */
function triageApproved(pilot, round) {
  if (
    pilot.triagedBy &&
    round.triage?.jobId === pilot.triagedBy &&
    canShipAfterTriage(round)
  ) {
    return pilot.triagedBy;
  }
}
