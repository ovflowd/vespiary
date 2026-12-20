import { z } from 'zod';

import { conflict } from '#core/errors.mjs';
import { manualReviewStatuses } from '#services/review/state.mjs';

import { digest, laneFor } from './queue-policy.mjs';
/** @import {Project, Job} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Lane,Enrollment} from './merge.mjs' */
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
 * @param {Job} job - Latest work
 * @param {Enrollment} [expected] - Approval that triggered automatic enrollment */
export async function reviewed(ctx, p, job, expected) {
  const m = workHead(p, job);
  const latest = await ctx.services.jobs.latestRound(job);
  if (latest.id !== job.id) {
    throw conflict('Superseded by another fix round');
  }
  const review = await ctx.services.jobs.latestReview(job.id);
  if (!review || review.projectId !== p.id || review.mode !== 'ro') {
    throw conflict('Missing read-only review');
  }
  const owner = await ownerDecision(ctx, job, review);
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
  const legacy =
    expected.head === undefined && expected.autopilot === undefined;
  const head = legacy ? review.metadata.baseCommit : expected.head;
  if (
    job.id !== expected.id ||
    job.projectId !== expected.project ||
    job.metadata.commit !== head ||
    ((!legacy || expected.review !== undefined) &&
      review.id !== expected.review) ||
    (legacy && review.metadata.mergeSource !== job.metadata.mergeSource)
  ) {
    throw conflict('Superseded review enrollment');
  }
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Job} job - Work
 * @param {Job} review - Latest attempt */
async function ownerDecision(ctx, job, review) {
  const m = job.metadata;
  let root = job;
  if (job.autopilot && job.autopilot.root !== job.id) {
    root = await ctx.services.jobs.get(job.autopilot.root);
  }
  const pilot = root.autopilot;
  if (!pilot) {
    return;
  }
  const fresh = await freshAfterLoop(ctx, root, job, review);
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
  return pilot.ownerDecision;
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Job} root - Series
 * @param {Job} work - Latest work
 * @param {Job} review - Latest attempt */
async function freshAfterLoop(ctx, root, work, review) {
  const pilot = root.autopilot;
  if (
    !pilot ||
    !manualReviewStatuses.includes(pilot.status ?? '') ||
    review.autopilot ||
    review.metadata.reviewCommit !== work.metadata.commit
  ) {
    return false;
  }
  let cutoff = pilot.reviewCutoffAt ?? null;
  if (cutoff === null) {
    cutoff = await ctx.services.reviews.manualCutoff(root.id);
  }
  return cutoff !== null && review.createdAt >= cutoff;
}

/** @param {Job} review - Latest attempt
 * @param {Job['metadata']} m - Work evidence */
function approves(review, m) {
  const summary = review.resultSummary ?? '';
  const approved =
    review.metadata.verdict === 'APPROVED' &&
    review.metadata.reviewedSha === m.commit;
  return (
    review.state === 'succeeded' &&
    review.metadata.reviewBlocked !== true &&
    review.metadata.baseCommit === m.commit &&
    review.metadata.mergeSource === m.mergeSource &&
    (approved ||
      (/^APPROVED(?:\r?\n|$)/.test(summary) && !/^BLOCKER\b/im.test(summary)))
  );
}
