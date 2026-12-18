import { z } from 'zod';

import { toJob } from './job-model.mjs';

export const landPolicy = z.strictObject({
  queueReviewedWork: z.boolean().default(true),
  requireSignature: z.boolean().default(true),
  checks: z
    .array(z.array(z.string().min(1).max(2048)).min(1).max(100))
    .max(64)
    .default([]),
});
export const overrides = z
  .record(z.string(), z.unknown())
  .refine(
    value =>
      value.land === undefined || landPolicy.safeParse(value.land).success,
    'Invalid land policy'
  )
  .optional();

/** @import {Job,ServiceDeps} from './types.d.ts' */
/** A fix branch may have a different job ID from the root of its series.
 * @param {ServiceDeps} deps - Job store
 * @param {Job} job - Any round */
export async function latestRound({ store }, job) {
  const root = job.branch?.replace(/-r\d+$/, '');
  if (!root) {
    return job;
  }
  const rows = await store.all(
    "SELECT * FROM jobs WHERE project_id = ? AND kind = 'agent' AND (branch = ? OR substr(branch,1,?) = ?) ORDER BY id DESC",
    [job.projectId, root, root.length + 2, `${root}-r`]
  );
  const row = rows.find(
    item =>
      item.branch === root || /^-r\d+$/.test(item.branch.slice(root.length))
  );
  return row ? toJob(row) : job;
}
/** @param {ServiceDeps} deps - Job store
 * @param {string} id - Reviewed job */
export async function latestReview({ store }, id) {
  const row = await store.get(
    "SELECT * FROM jobs WHERE parent_id = ? AND kind = 'review' ORDER BY id DESC LIMIT 1",
    [id]
  );
  return row ? toJob(row) : null;
}
