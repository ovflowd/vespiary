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
import { conflict } from '#core/errors.mjs';
import { queueAddress } from '#git/branches/work-target.mjs';
import { assertIdle, enrollmentOptions } from '#git/queue/edit-entry.mjs';
import { policyFor as queuePolicy } from '#git/queue/policy.mjs';
import { landingHead, readLane } from '#git/queue/state.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { ciSettings } from './ci.mjs';
import { issuePolicy } from './issues/references.mjs';
import { jobBranchPatterns, patterns } from './job-branch.mjs';
import { toJob } from './job-model.mjs';
import { getValue, setValue } from './kv.mjs';
import { clearHistory, readReview } from './merge-history.mjs';
import { enrollOnApproval, reviewPolicy } from './review/policy.mjs';
import { workBases, outsideQueue } from './work-base.mjs';

/** @import { enqueueSchema } from './queue/enqueue.mjs' */
/** @import {Row} from '#store/types.d.ts' */
/** @import {Context} from './review/autopilot.mjs' */
/** @import { ApprovalsDeps, Job, JobResult, ServiceDeps, QueueDeps, Project } from './types.d.ts' */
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
  return row ? readReview(store, row) : null;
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
/** Check the branch before recording a pickup request. The leader checks it
 * again, including requests left by previous releases.
 * @param {ServiceDeps & Pick<QueueDeps,'settings'>} deps - Completion transaction
 * @param {Project} project - Repository
 * @param {{id:string,head:unknown,review:string,autopilot?:boolean}} work - Approval
 * @param {{now:number|null,automatic:boolean}} request - Review finish and eligibility
 * @returns {Promise<string|undefined>} Why no landing is expected */
async function submitReview(deps, project, work, { now, automatic }) {
  if (project.sourceKind === 'git') {
    const services = {
      settings: deps.settings,
      kv: { get: getValue.bind(null, deps) },
    };
    const queue = await queuePolicy({ services }, project);
    const bases = await workBases(deps, project, [work.id]);
    const reason = outsideQueue(bases.get(work.id), queue.bases);
    if (reason) {
      return reason;
    }
  }
  if (automatic) {
    await setValue(deps, {
      namespace: 'merge.reviews',
      key: `${now}-${work.review}`,
      value: { project: project.id, ...work },
    });
  }
}

/** @param {Context['data']} data - Review series
 * @param {Context['policy']} policy - Effective review settings
 * @param {string|undefined} owner - Explicit owner decision
 * @returns {boolean} Whether approval requests enrollment */
const willEnrollApproval = (data, policy, owner) =>
  data.history.at(-1)?.verdict === 'APPROVED' &&
  enrollOnApproval(policy, owner);

/** Validate enrollment only for an owner decision that requests it.
 * @param {Pick<Context,'project'|'work'|'data'|'policy'> & {deps:ApprovalsDeps}} ctx - Locked work
 * @param {string} review - Reviewed job
 * @param {string} owner - Owner approval */
export async function assertOwnerEnrollment(
  { deps, project, work, data, policy },
  review,
  owner
) {
  if (!willEnrollApproval(data, policy, owner)) {
    const latest = await latestRound(deps, work);
    if (latest.id !== work.id) {
      throw conflict('Superseded by another fix round');
    }
    return;
  }
  await landingHead(project, work, latestRound.bind(null, deps));
  const bases = await workBases(deps, project, [work.id]);
  const base = bases.get(work.id);
  if (!base) {
    throw conflict('Cannot determine the branch this work was built for');
  }
  const queue = await queuePolicy({ services: deps }, project);
  const address = queueAddress(queue.bases, base);
  if (!address) {
    throw conflict('Choose a configured base to enroll this work');
  }
  const lane = await readLane({ services: deps }, project, address, {
    autopilot: true,
  });
  assertIdle(lane.entries);
  enrollmentOptions(lane.entries, work.id, review);
}

/** @param {Context} ctx - Locked series
 * @param {Job} job - Latest reviewer
 * @param {string} [owner] - Owner decision
 * @returns {Promise<string|undefined>} Why no landing is expected */
export async function requestEnrollment(
  { data, project, work, policy, deps },
  job,
  owner
) {
  if (data.history.at(-1)?.verdict !== 'APPROVED') {
    return;
  }
  return submitReview(
    deps,
    project,
    {
      id: work.id,
      head: work.metadata.commit,
      review: job.id,
      autopilot: true,
    },
    { now: job.finishedAt, automatic: willEnrollApproval(data, policy, owner) }
  );
}

/** @param {QueueDeps} deps - Queue store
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
    const project = await deps.projects.get(row.project_id, { idOnly: true });
    await submitReview(
      deps,
      project,
      {
        id: row.parent_id,
        head:
          fromJson(row.metadata, {}).reviewCommit ??
          result.metadata?.baseCommit,
        review: row.id,
      },
      { now, automatic: true }
    );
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
