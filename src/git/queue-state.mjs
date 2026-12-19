import { z } from 'zod';

import { conflict } from '#core/errors.mjs';

import { digest, laneFor } from './queue-policy.mjs';
/** @import {Project, Job} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Lane} from './merge.mjs' */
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
