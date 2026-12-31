import { conflict, notFound } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { cutText } from '#core/text.mjs';
import { parseInput } from '#core/validation.mjs';
import { scrubText } from '#services/logs/redaction.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { forUpdate, inProjects, sqlList, whereClause } from '#store/sql.mjs';

import {
  DELETE_CHUNK,
  CLEAR_EVENT_IDS,
  FINISHED_STATES,
  HISTORY_STATES,
  MAX_DELETE_IDS,
  PROGRESS_TEXT_MAX,
  UNACKED_SCAN_LIMIT,
} from './constants.mjs';
import { workRoot } from './decisions.mjs';
import { failureKind, toJob, visibleError } from './job-model.mjs';
import { hasPull, recordPullState, recordPush } from './job-push.mjs';
import {
  get,
  conditionsOf,
  list,
  count,
  page,
  counts,
  files,
  readOutput,
  readFile,
  readResult,
  reportPreview,
} from './job-read.mjs';
import { tree, setStack } from './job-relations.mjs';
import { forgetDeleted } from './job-search.mjs';
import {
  checkJobs,
  deleteJobRows,
  jobDigest,
  knowsAny,
  removeSchema,
  wasDeleted,
} from './job-set.mjs';
import {
  independentReview,
  latestReview,
  latestRound,
} from './merge-policy.mjs';
import { jobNotices as notices } from './notification-query.mjs';
import { clampLimit } from './pagination.mjs';
import { refusals } from './refusals.mjs';
import { reviewContext } from './review/context.mjs';
import { outsideReview } from './review/state.mjs';
import { workBases } from './work-base.mjs';

/** @import { z } from 'zod' */
/** @import { Paths } from '#core/types.d.ts' */
/**
 * @import {
 *   Actor,
 *   Job,
 *   JobsDeps,
 *   JobsService,
 *   ProjectsService,
 *   ServiceDeps,
 *   BoundOperations,
 * } from './types.d.ts'
 */

/** Read branch dependencies without loading prompts, results or per-job trees.
 * @param {ServiceDeps} deps - Primary
 * @param {string} project - Project id
 * @returns {Promise<{ jobs: (Job & { series: string })[], sources: string[] }>}
 * All jobs of the project and those still referenced by open work.
 */
async function branchHistory({ store }, project) {
  const rows = await store.all(
    `SELECT j.id,j.project_id,j.branch,j.base_ref,j.kind,j.parent_id,j.state,
            j.updated_at,j.finished_at,j.metadata,j.review_root,j.review_status,j.review_data,
            COALESCE(j.review_series_id,j.id) AS series
       FROM jobs j WHERE j.project_id=?`,
    [project]
  );
  const links = await store.all(
    `SELECT r.related_id FROM job_relations r JOIN jobs j ON j.id=r.job_id
      WHERE j.project_id=? AND j.state NOT IN ${sqlList(HISTORY_STATES)} AND r.relation<>'references'`,
    [project, ...HISTORY_STATES]
  );
  return {
    jobs: rows.map(row => ({ ...toJob(row), series: String(row.series) })),
    sources: links.map(row => String(row.related_id)),
  };
}

/** The job, the root of its series and the work it continues, as recorded when
 * each was queued. What a node reports later changes none of it. The series
 * stays known after a job in between is deleted.
 * @param {ServiceDeps} deps - Job store
 * @param {string} id - Job
 * @returns {Promise<string[]>} Ids, the job's first
 */
async function continuedWork({ store }, id) {
  const job = await store.get('SELECT review_series_id FROM jobs WHERE id=?', [
    id,
  ]);
  const ids = new Set([id, String(job?.review_series_id ?? id)]);
  // A set also visits what is added while going through it.
  for (const next of ids) {
    const rows = await store.all(
      "SELECT related_id FROM job_relations WHERE job_id=? AND relation IN ('fixOf','rerunOf','retryOf')",
      [next]
    );
    for (const row of rows) {
      ids.add(String(row.related_id));
    }
  }
  return [...ids];
}

/** Batch the display fields for queue polls, tolerating deleted jobs.
 * @param {ServiceDeps} deps - Job store
 * @param {string[]} ids - Work, its reviews and the queue's own jobs
 * @returns {Promise<Map<any, any>>} Display fields by job id.
 */
async function mergeLabels({ store }, ids) {
  const labels = new Map();
  for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
    const chunk = ids.slice(i, i + DELETE_CHUNK);
    const rows = await store.all(
      `SELECT j.id,j.title,j.parent_id,j.state,j.started_at,j.error,j.failure_kind,j.metadata,n.name AS node
         FROM jobs j LEFT JOIN nodes n ON n.id = j.lease_node WHERE j.id IN ${sqlList(chunk)}`,
      chunk
    );
    for (const row of rows) {
      const { verdict, parkReason } = fromJson(row.metadata, {});
      labels.set(row.id, {
        title: row.title,
        parentId: row.parent_id,
        verdict: typeof verdict === 'string' ? verdict : undefined,
        state: String(row.state),
        startedAt: row.started_at === null ? null : Number(row.started_at),
        error: visibleError(row),
        ...failureKind(row),
        node: row.node === null ? undefined : String(row.node),
        parkReason,
      });
    }
  }
  return labels;
}

/**
 * The project of each job that still exists.
 * @param {ServiceDeps} deps - Job store
 * @param {string[]} ids - Job ids
 * @returns {Promise<Map<string,string>>} Project id by job id
 */
async function projectsOf({ store }, ids) {
  const projects = new Map();
  for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
    const chunk = ids.slice(i, i + DELETE_CHUNK);
    const rows = await store.all(
      `SELECT id,project_id FROM jobs WHERE id IN ${sqlList(chunk)}`,
      chunk
    );
    for (const row of rows) {
      projects.set(row.id, row.project_id);
    }
  }
  return projects;
}

/**
 * Publishes a worker's progress line (MCP report_progress) as an event;
 * nothing is stored on the job row.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} id - The job id
 * @param {string} text - The progress line
 * @param {Actor} actor - Who reported it
 * @returns {Promise<void>}
 */
const progress = async (deps, id, text, actor) => {
  const job = await get(deps, id);
  const line = cutText(
    scrubText(text, Infinity).replaceAll(/\s+/g, ' ').trim(),
    PROGRESS_TEXT_MAX
  );

  if (!line) {
    return;
  }

  await deps.tx.append(
    'job.progress',
    { kind: 'job', id },
    { jobId: id, projectId: job.projectId, text: line, by: actor.by }
  );
};

/**
 * Finished jobs the orchestrator has not acknowledged yet (the waker nudges
 * until they are), newest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ limit?: number,projectIds?:string[]|null }} [options] - How many and where
 * @returns {Promise<Job[]>} The jobs
 */
const unacked = async ({ store }, options = {}) => {
  const { where, params } = whereClause([
    [`state IN ${sqlList(FINISHED_STATES)}`, ...FINISHED_STATES],
    ['finished_at IS NOT NULL'],
    inProjects('project_id', options.projectIds),
  ]);
  const acked =
    store.driver === 'postgres'
      ? "metadata ->> 'ackedAt'"
      : "json_extract(metadata, '$.ackedAt')";
  // The waker asks every few seconds and nearly every finished job is
  // acknowledged: pick by id, and read only the others.
  const rows = await store.all(
    `SELECT * FROM jobs WHERE id IN (
       SELECT id FROM jobs ${where}
       ORDER BY finished_at DESC LIMIT ${UNACKED_SCAN_LIMIT}
     ) AND ${acked} IS NULL ORDER BY finished_at DESC LIMIT ?`,
    [...params, clampLimit(options.limit)]
  );

  return rows.map(toJob);
};

/**
 * Marks one job acknowledged unless it already is.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The job id
 * @param {Actor & { now: number }} ack - Who acknowledged it, and when
 * @returns {Promise<boolean>} Whether this call acknowledged it
 */
const ackOne = async ({ store }, id, { by, now }) => {
  const row = await store.get(
    `SELECT metadata FROM jobs WHERE id = ?${forUpdate(store)}`,
    [id]
  );

  if (!row) {
    throw notFound(`job ${id} not found`);
  }

  const metadata = fromJson(row.metadata, {});

  if (metadata.ackedAt) {
    return false;
  }

  await store.run('UPDATE jobs SET metadata = ?, updated_at = ? WHERE id = ?', [
    toJson({ ...metadata, ackedAt: now, ackedBy: by }),
    now,
    id,
  ]);

  return true;
};

/**
 * Acknowledges finished jobs, so the waker stops nudging about them.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string[]} ids - The job ids
 * @param {Actor} actor - Who acknowledged them
 * @returns {Promise<{ acked: string[] }>} The ids this call acknowledged
 */
const ack = (deps, ids, actor) =>
  deps.tx.run(async () => {
    const now = deps.clock.now();
    /** @type {string[]} */
    const acked = [];

    for (const id of new Set(ids)) {
      const done = await ackOne(deps, id, { by: actor.by, now });

      if (done) {
        acked.push(id);
      }
    }

    if (acked.length > 0) {
      await deps.tx.append('job.updated', null, {
        jobIds: acked,
        acked: true,
        by: actor.by,
      });
    }

    return { acked };
  });

export { bulkFields, removeSchema } from './job-set.mjs';

/**
 * Captures the complete target set and a bounded list for review.
 *
 * @param {JobsDeps} deps - The store and projects
 * @param {z.input<typeof removeSchema> | {project?: string, state?: 'queued' | 'parked'}} input - The resolved operation
 * @param {{ check?: (projectIds: string[]) => void }} [options] - Refuses a set
 * in projects the caller may not act on
 * @returns {Promise<{count: number, expected: string, items: {title:string,detail:string}[]}>} The confirmation snapshot
 */
const preview = async (deps, input, { check } = {}) => {
  const query =
    'ids' in input
      ? { ids: input.ids, state: [...HISTORY_STATES] }
      : {
          project: input.project,
          q: 'all' in input ? input.q : undefined,
          state:
            'all' in input
              ? [input.state ?? HISTORY_STATES].flat()
              : (input.state ?? 'queued'),
        };
  const conditions = await conditionsOf(deps, query, { idOnly: true });
  const { where, params } = whereClause([
    ...(conditions ?? []),
    ('ids' in input || 'all' in input) && outsideReview,
  ]);
  const rows = await deps.store.all(
    `SELECT id, project_id, title, state FROM jobs ${where} ORDER BY created_at DESC, id`,
    params
  );
  check?.(rows.map(row => /** @type {string} */ (row.project_id)));
  const ids = rows.map(row => /** @type {string} */ (row.id));

  return {
    count: ids.length,
    expected: jobDigest(ids),
    items: rows.slice(0, 100).map(row => ({
      title: String(row.title),
      detail: String(row.state),
    })),
  };
};

/**
 * Deletes finished jobs (succeeded, failed or cancelled) from the history:
 * the ones named, or every one matching a project and states. Jobs that are
 * not finished are left alone, so a job retried meanwhile survives. Each
 * node's janitor removes the deleted jobs' files and idle worktrees.
 *
 * @param {JobsDeps} deps - The store, transactor and projects
 * @param {z.input<typeof removeSchema>} input - Job ids, or a filter
 * @param {Actor} actor - Who deleted them
 * @param {{ idOnly?: boolean, check?: (projectIds: string[]) => void }} [options]
 * - Require a resolved project id, and refuse all for a job in a project the
 * caller may not act on
 * @returns {Promise<{ deleted: number, ids: string[] }>} How many jobs were
 * deleted, and the ids of at most MAX_DELETE_IDS of them
 */
const remove = async (deps, input, actor, options) => {
  const target = parseInput(removeSchema, input, 'jobs to delete');
  const states =
    'ids' in target ? HISTORY_STATES : (target.state ?? HISTORY_STATES);
  const conditions = await conditionsOf(
    deps,
    {
      state: [states].flat(),
      project: 'ids' in target ? undefined : target.project,
      q: 'ids' in target ? undefined : target.q,
    },
    options
  );
  const ids = 'ids' in target ? [...new Set(target.ids)] : [];
  const { where, params } = whereClause([
    ...(conditions ?? []),
    outsideReview,
    ids.length > 0 && [`id IN ${sqlList(ids)}`, ...ids],
  ]);

  return deps.tx.run(async () => {
    const rows = await deps.store.all(
      `SELECT id, project_id FROM jobs ${where}${forUpdate(deps.store)}`,
      params
    );
    const deleted = rows.map(row => /** @type {string} */ (row.id));

    options?.check?.(rows.map(row => /** @type {string} */ (row.project_id)));
    checkJobs(deleted, target.expected);
    await deleteJobRows(deps, deleted);

    // The jobs can no longer be looked up, so the event names their projects
    // for the streams of people limited to some.
    if (deleted.length > 0) {
      const listed = rows.slice(0, CLEAR_EVENT_IDS);

      await deps.tx.append('job.updated', null, {
        jobIds: listed.map(row => row.id),
        projectIds: listed.map(row => row.project_id),
        deleted: deleted.length,
        by: actor.by,
      });
    }

    // A filter can match the whole history: the count is exact, the ids are
    // capped like an ids request so the response stays small.
    return {
      deleted: deleted.length,
      ids: deleted.slice(0, MAX_DELETE_IDS),
    };
  });
};

/**
 * Deletes one finished job from the history.
 *
 * @param {JobsDeps} deps - The store, transactor and projects
 * @param {string} id - The job id
 * @param {Actor} actor - Who deleted it
 * @param {{ check?: (projectIds: string[]) => void }} [options] - As of `remove`
 * @returns {Promise<{ deleted: number, ids: string[] }>} The deleted job
 */
const removeOne = async (deps, id, actor, options) => {
  const job = await get(deps, id);

  if (!HISTORY_STATES.includes(/** @type {any} */ (job.state))) {
    throw conflict(
      `only succeeded, failed or cancelled jobs can be deleted (job ${id} is ${job.state})`
    );
  }

  const result = await remove(deps, { ids: [id] }, actor, options);

  if (result.deleted === 0) {
    throw conflict(`job ${id} changed state and was not deleted`);
  }

  return result;
};

/**
 * The read side of jobs, plus the annotations that do not change their
 * state: progress lines, acknowledgements and metadata.
 *
 * @param {ServiceDeps & { paths: Paths }} deps - The store, transactor,
 * clock and the home's paths
 * @param {{ projects: ProjectsService }} services - The projects service
 * @returns {BoundOperations<{ workBases: typeof workBases, get: typeof get, tree:
 * typeof tree, setStack: typeof setStack, mergeLabels: typeof mergeLabels, projectsOf: typeof
 * projectsOf, branchHistory: typeof branchHistory, continuedWork: typeof
 * continuedWork, workRoot: typeof workRoot, reviewContext: typeof
 * reviewContext, independentReview: typeof independentReview, latestReview:
 * typeof latestReview, latestRound: typeof
 * latestRound, refusals: typeof refusals, list: typeof list, notices: typeof
 * notices, count: typeof count, page: typeof page, counts: typeof counts,
 * files: typeof files, readOutput: typeof readOutput, readFile: typeof
 * readFile, readResult: typeof readResult, reportPreview: typeof reportPreview,
 * progress: typeof progress, unacked: typeof unacked, ack: typeof ack, preview:
 * typeof preview, remove: typeof remove, removeOne: typeof removeOne,
 * wasDeleted: typeof wasDeleted, forgetDeleted: typeof forgetDeleted, knowsAny: typeof knowsAny,
 * recordPush: typeof recordPush, recordPullState: typeof recordPullState,
 * hasPull: typeof hasPull }>} The job
 * operations bound to these dependencies.
 */
export const createJobsService = (deps, { projects }) =>
  bindOperations(
    { ...deps, projects },
    {
      workBases,
      get,
      tree,
      setStack,
      mergeLabels,
      projectsOf,
      branchHistory,
      continuedWork,
      workRoot,
      reviewContext,
      independentReview,
      latestReview,
      latestRound,
      refusals,
      list,
      notices,
      count,
      page,
      counts,
      files,
      readOutput,
      readFile,
      readResult,
      reportPreview,
      progress,
      unacked,
      ack,
      preview,
      remove,
      removeOne,
      wasDeleted,
      forgetDeleted,
      knowsAny,
      recordPush,
      recordPullState,
      hasPull,
    }
  );
