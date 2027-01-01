import { z } from 'zod';

import { providerOverrides } from '#config/effort.mjs';
import { isPlainObject } from '#config/plain-object.mjs';
import {
  storedProjectReview,
  spawnPolicy,
  stallTimeoutMin,
} from '#config/sections/agents.mjs';
import { projectCpuSchema } from '#config/sections/capacity.mjs';
import { projectPolicy } from '#config/sections/git-policy.mjs';
import { projectRules } from '#config/sections/landing.mjs';
import { landPolicy, storedPolicy } from '#config/sections/merge-queue.mjs';
import { acceptsEnrollment, enrollmentTarget } from '#git/queue/policy.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { ciRepairSchema } from './ci-repair-limits.mjs';
import { ciSettings } from './ci.mjs';
import { workRoot } from './decisions.mjs';
import { issuePolicy } from './issues/references.mjs';
import { jobBranchPatterns, patterns } from './job-branch.mjs';
import { toJob } from './job-model.mjs';
import { get as getJob } from './job-read.mjs';
import { getValue, keys, setValue } from './kv.mjs';
import { clearHistory, commissioned, readReview } from './merge-history.mjs';
import { fileAfterLoop } from './review/followup-filing.mjs';
import { enrollOnApproval, reviewPolicy } from './review/policy.mjs';
import { workBases } from './work-base.mjs';

/** @import { enqueueSchema } from './queue/enqueue.mjs' */
/** @import {Row} from '#store/types.d.ts' */
/** @import {Context} from './review/autopilot.mjs' */
/** @import { Round } from './review/prompts.mjs' */
/** @import { Job, JobResult, ServiceDeps, QueueDeps, Project } from './types.d.ts' */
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
 * @param {boolean} [fixRounds] - Whether blockers of earlier rounds that its
 * own loop got past are fine
 * @returns {Promise<boolean>} Whether this review can stand on its own */
export async function independentReview(deps, entry, fixRounds) {
  const { id, head, review } = entry;
  // The daemon queues check repair reviews as merge-queue. A review
  // attached to a loop later keeps its original creator.
  const latest = await latestReview(deps, id);
  if (
    !latest ||
    latest.id !== review ||
    latest.state !== 'succeeded' ||
    latest.metadata.verdict !== 'APPROVED' ||
    latest.metadata.reviewedSha !== head ||
    !commissioned(latest)
  ) {
    return false;
  }
  return clearHistory(deps.store, latest, { id, head, fixRounds });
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
/** @param {ServiceDeps & Pick<QueueDeps,'settings'>} deps - Job and settings reader
 * @returns {Parameters<typeof enrollmentTarget>[0]} Queue lookup in the caller's transaction */
export function reviewQueueContext(deps) {
  return {
    services: {
      settings: deps.settings,
      kv: { get: getValue.bind(null, deps), keys: keys.bind(null, deps) },
      jobs: {
        get: getJob.bind(null, deps),
        workBases: workBases.bind(null, deps),
        workRoot: workRoot.bind(null, deps),
      },
    },
  };
}

/** Check the branch before recording a pickup request. The leader checks it
 * again, including requests left by previous releases.
 * @param {ServiceDeps & Pick<QueueDeps,'settings'>} deps - Completion transaction
 * @param {Project} project - Repository
 * @param {{id:string,head:unknown,review:string,autopilot?:boolean}} work - Approval
 * @param {{now:number|null,automatic:boolean}} request - Review finish and eligibility
 * @returns {Promise<{reason?:string,pending?:boolean}>} Whether enrollment must wait or cannot proceed */
async function submitReview(deps, project, work, { now, automatic }) {
  /** @type {{reason?:string,pending?:boolean}} */
  let target = {};
  if (project.sourceKind === 'git') {
    const resolved = await enrollmentTarget(
      reviewQueueContext(deps),
      project,
      work.id
    );
    const { reason, pending, retained, policy } = resolved;
    target = { reason, pending };
    if (reason && !pending) {
      return target;
    }
    if (
      retained &&
      !acceptsEnrollment(project, policy, retained, work.autopilot)
    ) {
      return { reason: 'Enable automatic enrollment for this merge queue' };
    }
  }
  if (automatic) {
    await setValue(deps, {
      namespace: 'merge.reviews',
      key: `${now}-${work.review}`,
      value: { project: project.id, ...work },
    });
  }
  if (target.pending && !automatic) {
    return { reason: 'Automatic enrollment is off for this review.' };
  }
  return target;
}

/** @param {Context} ctx - Locked series
 * @param {Job} job - Review that approved the work or whose findings the owner accepted
 * @param {string} [owner] - Verified owner decision
 * @returns {ReturnType<typeof submitReview>} Whether enrollment must wait or cannot proceed */
export async function requestEnrollment(
  { project, work, policy, deps },
  job,
  owner
) {
  return submitReview(
    deps,
    project,
    {
      id: work.id,
      head: work.metadata.commit,
      review: job.id,
      autopilot: true,
    },
    { now: job.finishedAt, automatic: enrollOnApproval(policy, owner) }
  );
}

/** Publish the approval after its follow-ups are filed in the same transaction.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Completed review
 * @param {JobResult & {round?: Round}} result - Outcome and validated findings
 * @param {{now: number, parent?: Row}} options - Finish time and reviewed work */
export async function enrollReview(deps, row, result, { now, parent }) {
  const approved =
    row.kind === 'review' &&
    row.parent_id &&
    !result.metadata?.reviewBlocked &&
    (result.metadata?.verdict === 'APPROVED' ||
      result.resultSummary?.startsWith('APPROVED'));
  if (!approved) {
    return;
  }
  if (parent) {
    await fileAfterLoop(deps, parent, result.round);
  }
  const project = await deps.projects.get(row.project_id, { idOnly: true });
  await submitReview(
    deps,
    project,
    {
      id: row.parent_id,
      head:
        fromJson(row.metadata, {}).reviewCommit ?? result.metadata?.baseCommit,
      review: row.id,
    },
    { now, automatic: true }
  );
}

/**
 * Detect values saved before CI became a reserved override.
 * @param {unknown} ci - Stored override
 * @returns {boolean} Whether it is a legacy value
 */
export const isLegacyCi = ci =>
  ci !== undefined && !ciSettings.safeParse(ci).success;

const jsonValue = z.json();
const legacyCiSchema = z
  .unknown()
  .refine(
    ci => isLegacyCi(ci) && jsonValue.safeParse(ci).success,
    'legacyCi must be an inactive legacy CI value'
  )
  .optional();

export const singleCiOverride = z.refine(
  (
    /** @type {{providerOverrides?: Record<string, unknown>, legacyCi?: unknown}} */ {
      legacyCi,
      providerOverrides: active,
    }
  ) => legacyCi === undefined || active?.ci === undefined,
  'Use either legacyCi or providerOverrides.ci on a project'
);

/** An older node refuses a policy with a key it does not know, so `null` takes
 * `jobChecks` out instead of being stored.
 * @param {Record<string, unknown>} overrides - Validated overrides
 * @returns {Record<string, unknown>} What is stored */
function withoutUnset(overrides) {
  const kept = { ...overrides };
  // Stored values of 0.3.0 development builds remain, so never use this name again.
  delete kept.checkSelection;
  // An older release would read a stored `null` as a list it cannot read.
  if (kept.checkSteps === null) {
    delete kept.checkSteps;
  }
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
 * @param {{providerOverrides?: Record<string, unknown>, legacyCi?: unknown}} data - Validated input
 * @param {Record<string, unknown> | null} [previous] - Original overrides
 * @returns {string | undefined} The JSON to store
 */
export function serializeOverrides(
  { providerOverrides: replacement, legacyCi },
  previous
) {
  if (replacement === undefined && legacyCi === undefined) {
    return undefined;
  }
  const next = withoutUnset(replacement ?? previous ?? {});
  const { ci, ...overrides } = next;
  if (legacyCi !== undefined) {
    return toJson({ ...overrides, ci: legacyCi });
  }
  if (ci === undefined && isLegacyCi(previous?.ci)) {
    return toJson({ ...overrides, ci: previous?.ci });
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
  // A setting of development builds of 0.3.0, which nothing reads any more.
  delete value.checkSelection;
  // Anything but an object stays unreadable instead of hiding the project.
  if (value.checkSteps !== undefined && !isPlainObject(value.checkSteps)) {
    value.checkSteps = { unreadable: value.checkSteps };
  }
  // Before CPU limits, projects could store arbitrary data under this key.
  if (
    value.cpu !== undefined &&
    !projectCpuSchema.safeParse(value.cpu).success
  ) {
    delete value.cpu;
  }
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
export const projectOverrideFields = {
  providerOverrides: overrideSchema,
  legacyCi: legacyCiSchema,
};

export const projectSettings = z.looseObject({
  cpu: projectCpuSchema.optional(),
  clone: z.enum(['full', 'blobless']).optional(),
  ci: ciSettings.nullish(),
  ciRepair: ciRepairSchema.nullish(),
  spawn: spawnPolicy.partial().optional(),
  stall: z.strictObject({ timeoutMin: stallTimeoutMin }).nullish(),
  review: reviewPolicy.optional(),
  gitPolicy: projectPolicy.optional(),
  issues: issuePolicy.optional(),
  protectedBranches: patterns.optional(),
  jobBranchPatterns: jobBranchPatterns.optional(),
  land: landPolicy.optional(),
  mergeQueue: landPolicy.optional(),
  rules: projectRules.optional(),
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

/** @param {ServiceDeps} deps - Job store
 * @param {string} projectId - Repository
 * @param {string} commit - What a job ended on
 * @returns {Promise<Job[]>} Succeeded writing jobs that ended on it */
export async function writersOf({ store }, projectId, commit) {
  const rows = await store.all(
    `SELECT * FROM jobs WHERE project_id = ? AND mode = 'rw' AND state = 'succeeded'
       AND metadata ->> 'commit' = ?`,
    [projectId, commit]
  );
  return rows.map(toJob);
}
