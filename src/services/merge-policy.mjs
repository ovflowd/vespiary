import { z } from 'zod';

import { providerOverrides } from '#config/effort.mjs';
import { isPlainObject } from '#config/plain-object.mjs';
import {
  storedProjectReview,
  spawnPolicy,
  stallTimeoutMin,
} from '#config/sections/agents.mjs';
import { projectPolicy } from '#config/sections/git-policy.mjs';
import { landPolicy, storedPolicy } from '#config/sections/merge-queue.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { ciSettings } from './ci.mjs';
import { issuePolicy } from './issues/references.mjs';
import { jobBranchPatterns, patterns } from './job-branch.mjs';
import { parseReview, toJob } from './job-model.mjs';
import { setValue } from './kv.mjs';
import { reviewPolicy } from './review/policy.mjs';

/** @import { enqueueSchema } from './queue/enqueue.mjs' */
/** @import {Row} from '#store/types.d.ts' */
/** @import { Job, JobResult, ServiceDeps } from './types.d.ts' */
/**
 * A fix branch may have a different job ID from the root of its series, and a
 * different name from the branch of the first round. A round that failed or was
 * cancelled left nothing to land, so the one before it still counts.
 * @param {ServiceDeps} deps - Job store
 * @param {Job} job - Any round
 * @returns {Promise<Job>} The newest round that counts
 */
export async function latestRound({ store }, job) {
  const root = job.branch?.replace(/-r\d+$/, '');
  if (!root) {
    return job;
  }
  // Postgres may collate a branch range differently from its prefix.
  const [series, params] =
    store.driver === 'postgres'
      ? [
          '(branch = ? OR substr(branch,1,?) = ?)',
          [root, root.length + 2, `${root}-r`],
        ]
      : ['branch >= ? AND branch < ?', [root, `${root}-s`]];
  const first = job.autopilot?.root ?? job.id;
  const rows = await store.all(
    `SELECT * FROM jobs WHERE kind = 'agent' AND state NOT IN ('failed','cancelled') AND id IN (
       SELECT id FROM jobs WHERE project_id = ? AND ${series}
       UNION SELECT id FROM jobs WHERE review_root = ? AND project_id = ?
     ) ORDER BY id DESC`,
    [job.projectId, ...params, first, job.projectId]
  );
  const row = rows.find(
    item =>
      item.review_root === first ||
      item.branch === root ||
      /^-r\d+$/.test(item.branch.slice(root.length))
  );
  return row ? toJob(row) : job;
}

/**
 * For legacy rows without attempt numbers, prefer active reviews, then
 * completion order.
 * @param {ServiceDeps} deps - Job store
 * @param {string} id - Reviewed job
 * @returns {Promise<Job | null>} The newest review, or null
 */
export async function latestReview({ store }, id) {
  const row = await store.get(
    `SELECT * FROM jobs WHERE parent_id = ? AND kind = 'review' AND created_by <> 'review-triage'
     ORDER BY review_attempt DESC,
       CASE WHEN state IN ('queued','leased','running','parked') THEN 0 ELSE 1 END,
       finished_at DESC NULLS FIRST, id DESC LIMIT 1`,
    [id]
  );
  if (!row) {
    return null;
  }
  const job = toJob(row);
  // Legacy reviews may lack verdicts or pins. Even numbered approvals
  // may have been parsed before an upgrade while enrollment was pending.
  if (
    job.state === 'succeeded' &&
    !(row.review_root && job.metadata.classifiedReview === true) &&
    (job.metadata.verdict === 'APPROVED' ||
      Number(row.review_attempt) === 0 ||
      job.metadata.reviewCommit === undefined)
  ) {
    const evidence = await store.get(
      `SELECT jobs.metadata, job_results.text FROM jobs
       LEFT JOIN job_results ON job_results.job_id = ? WHERE jobs.id = ?`,
      [job.id, id]
    );
    const parsed = parseReview(
      { ...row, reviewFiles: job.metadata.reviewFiles },
      evidence?.text ?? job.resultSummary ?? '',
      fromJson(evidence?.metadata, {}).commit,
      job.metadata.baseCommit
    );
    Object.assign(job.metadata, parsed);
  }
  return job;
}

/** A standing grant needs a current review commissioned independently and
 * a clear history for both the published commit and the work it continues.
 * @param {ServiceDeps} deps - Job store
 * @param {{id:string,head:string,review:string}} entry - Reviewed work
 * @returns {Promise<boolean>} Whether this review can stand on its own */
export async function independentReview(deps, { id, head, review }) {
  // The daemon queues check repair reviews as merge-queue. A review
  // attached to a loop later keeps its original creator.
  const latest = await latestReview(deps, id);
  if (
    !latest ||
    latest.id !== review ||
    latest.state !== 'succeeded' ||
    latest.metadata.verdict !== 'APPROVED' ||
    latest.metadata.reviewedSha !== head ||
    !(
      latest.createdBy === 'review-autopilot' ||
      latest.createdBy === 'merge-queue' ||
      /^person:[^:]+$/.test(latest.createdBy)
    )
  ) {
    return false;
  }
  return clearHistory(deps.store, latest, id, head);
}

/** @param {ServiceDeps['store']} store - Job store
 * @param {Job} latest - Current review
 * @param {string} id - Reviewed work
 * @param {string} head - Published commit
 * @returns {Promise<boolean>} Whether earlier reviews allow standing approval */
async function clearHistory(store, latest, id, head) {
  const work = await store.get(
    `SELECT j.branch, j.created_by, COALESCE(j.review_series_id,j.id) AS series,
            COALESCE(j.review_root,j.id) AS root, r.review_data
       FROM jobs j LEFT JOIN jobs r ON r.id=COALESCE(j.review_root,j.id)
      WHERE j.id=? AND j.project_id=?`,
    [id, latest.projectId]
  );
  if (
    !work ||
    (latest.createdBy === 'merge-queue' && work.created_by !== 'merge-queue')
  ) {
    return false;
  }
  const { history = [] } = fromJson(work.review_data, {});
  const requested = 'CHANGES REQUESTED';
  if (
    history.some(
      (/** @type {{verdict:string}} */ round) => round.verdict === requested
    )
  ) {
    return false;
  }
  // Older rounds can share only the branch name. A separate submission
  // of the same head can have an entirely different series.
  const branch = work.branch?.replace(/-r\d+$/, '') ?? null;
  const round =
    store.driver === 'postgres'
      ? "regexp_replace(w.branch, '-r[0-9]+$', '') = ?"
      : "(w.branch = ? OR (w.branch GLOB '*[0-9]' AND rtrim(w.branch, '0123456789') = ?))";
  const prior = await store.get(
    `SELECT v.id FROM jobs v LEFT JOIN jobs w ON w.id=v.parent_id
      WHERE v.project_id=? AND v.kind='review' AND v.state='succeeded'
        AND v.created_by <> 'review-triage' AND v.metadata ->> 'verdict' = ?
        AND (v.parent_id IN (?, ?, ?) OR v.review_series_id=? OR v.review_root=?
          OR v.metadata ->> 'reviewedSha' = ? OR w.metadata ->> 'commit' = ?
          OR ${round}) LIMIT 1`,
    [
      latest.projectId,
      requested,
      id,
      work.series,
      work.root,
      work.series,
      work.root,
      head,
      head,
      branch,
      ...(store.driver === 'postgres' ? [] : [branch && `${branch}-r`]),
    ]
  );
  return !prior;
}

/** @param {ServiceDeps['store']} store - Job store
 * @param {z.output<typeof enqueueSchema>} data - Validated job */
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
 * @param {Row} row - Completed job
 * @param {JobResult} result - Executor outcome
 * @param {number} now - Finish time
 * @returns {Promise<boolean>} Whether the review approved its work */
export async function enrollReview(deps, row, result, now) {
  const approved =
    row.kind === 'review' &&
    row.parent_id &&
    !result.metadata?.reviewBlocked &&
    (result.metadata?.verdict === 'APPROVED' ||
      result.resultSummary?.startsWith('APPROVED'));
  if (approved) {
    await setValue(deps, {
      namespace: 'merge.reviews',
      key: `${now}-${row.id}`,
      value: {
        project: row.project_id,
        id: row.parent_id,
        head:
          fromJson(row.metadata, {}).reviewCommit ??
          result.metadata?.baseCommit,
        review: row.id,
      },
    });
  }
  return Boolean(approved);
}

/**
 * Detect values saved before CI became a reserved override.
 * @param {unknown} ci - Stored override
 * @returns {boolean} Whether it is a legacy value
 */
const isLegacyCi = ci => ci !== undefined && !ciSettings.safeParse(ci).success;

/** An older node refuses a policy with a key it does not know, so `null` takes
 * this one out instead of being stored.
 * @param {Record<string, unknown>} overrides - Validated overrides
 * @returns {Record<string, unknown>} What is stored */
function withoutUnset(overrides) {
  const kept = { ...overrides };
  for (const key of ['mergeQueue', 'land']) {
    const policy = kept[key];
    if (isPlainObject(policy) && policy.jobChecks === null) {
      const { jobChecks: _, ...rest } = policy;
      kept[key] = rest;
    }
  }
  return kept;
}

/**
 * Keep an omitted legacy CI override on replacement, and clear CI on an explicit null.
 * @param {Record<string, unknown> | undefined} replacement - Validated replacement
 * @param {unknown} [previousCi] - Original stored value
 * @returns {string | undefined} The JSON to store
 */
export function serializeOverrides(replacement, previousCi) {
  if (replacement === undefined) {
    return undefined;
  }
  const next = withoutUnset(replacement);
  const { ci, ...overrides } = next;
  if (ci === undefined && isLegacyCi(previousCi)) {
    return toJson({ ...overrides, ci: previousCi });
  }
  return toJson(ci === null ? overrides : next);
}

/**
 * Parses the sparse overrides saved on a project.
 *
 * @param {unknown} raw - Sparse project overrides
 * @param {boolean} includeLegacyCi - Keep the original value for an owner export or update
 * @returns {any} The parsed overrides
 */
export function storedOverrides(raw, includeLegacyCi = false) {
  const parsed = fromJson(raw, null);
  if (!isPlainObject(parsed)) {
    return parsed;
  }
  const value = storedProjectReview({ ...parsed });
  if (!includeLegacyCi && isLegacyCi(value.ci)) {
    delete value.ci;
  }
  for (const key of ['mergeQueue', 'land']) {
    if (value[key]) {
      value[key] = storedPolicy(value[key]);
    }
  }
  return value;
}

export const overrideSchema = providerOverrides
  .unwrap()
  .refine(
    values => projectSettings.safeParse(values).success,
    'Invalid project policy'
  )
  .optional();
const projectSettings = z.looseObject({
  clone: z.enum(['full', 'blobless']).optional(),
  ci: ciSettings.nullish(),
  spawn: spawnPolicy.partial().optional(),
  stall: z.strictObject({ timeoutMin: stallTimeoutMin }).nullish(),
  review: reviewPolicy.optional(),
  gitPolicy: projectPolicy.optional(),
  issues: issuePolicy.optional(),
  protectedBranches: patterns.optional(),
  jobBranchPatterns: jobBranchPatterns.optional(),
  land: landPolicy.optional(),
  mergeQueue: landPolicy.optional(),
});

/**
 * Validate without materializing defaults over inherited settings.
 * @param {Row} row - Stored project
 * @returns {boolean} Whether they validate
 */
export const validSettings = row => {
  const values = storedOverrides(row.provider_overrides);
  return overrideSchema.safeParse(values).success;
};

/**
 * Names the projects whose stored settings no longer validate.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<string[]>} The project names
 */
export const invalidSettings = async ({ store }) => {
  const rows = await store.all(
    'SELECT name, provider_overrides FROM projects ORDER BY name'
  );
  return rows.filter(row => !validSettings(row)).map(row => String(row.name));
};
