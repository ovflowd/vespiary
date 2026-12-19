import { z } from 'zod';

import { landPolicy, storedPolicy } from '#config/sections/merge-queue.mjs';

import { toJob } from './job-model.mjs';
import { setValue } from './kv.mjs';
import { fromJson } from './utils.mjs';
export const overrides = z
  .record(z.string(), z.unknown())
  .refine(
    value =>
      (value.land === undefined || landPolicy.safeParse(value.land).success) &&
      (value.mergeQueue === undefined ||
        landPolicy.safeParse(value.mergeQueue).success),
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
/** @param {ServiceDeps['store']} store - Job store
 * @param {z.output<typeof import('./queue/manage.mjs').enqueueSchema>} data - Validated job */
export async function pinReview(store, data) {
  if (data.kind === 'review' && data.parentId) {
    data.mode ??= 'ro';
  }
  if (data.kind === 'review' && data.parentId && !data.baseRef) {
    const parent = await store.get(
      "SELECT metadata FROM jobs WHERE id = ? AND state = 'succeeded'",
      [data.parentId]
    );
    const head = fromJson(parent?.metadata, {}).commit;
    if (typeof head === 'string' && /^[a-f0-9]{40}$/.test(head)) {
      data.baseRef = head;
    }
  }
}
/** @param {ServiceDeps} deps - Queue store
 * @param {import('#store/types.d.ts').Row} row - Completed job
 * @param {import('./types.d.ts').JobResult} result - Executor outcome
 * @param {number} now - Finish time */
export async function enrollReview(deps, row, result, now) {
  if (
    row.kind === 'review' &&
    row.parent_id &&
    result.resultSummary?.startsWith('APPROVED')
  ) {
    await setValue(deps, {
      namespace: 'merge.reviews',
      key: `${now}-${row.id}`,
      value: { project: row.project_id, id: row.parent_id },
    });
  }
}

/** @param {unknown} raw - Sparse project overrides */
export function storedOverrides(raw) {
  const value = fromJson(raw, {});
  for (const key of ['mergeQueue', 'land']) {
    if (value[key]) {
      value[key] = storedPolicy(value[key]);
    }
  }
  return value;
}
