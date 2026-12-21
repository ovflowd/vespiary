import { conflict, notFound } from '#core/errors.mjs';
import { scrubText } from '#services/logs.mjs';

import {
  CLEAR_EVENT_IDS,
  DELETE_CHUNK,
  FINISHED_STATES,
  HISTORY_STATES,
  MAX_DELETE_IDS,
  PROGRESS_TEXT_MAX,
  UNACKED_SCAN_LIMIT,
} from './constants.mjs';
import { toJob } from './job-model.mjs';
import { recordPullState, recordPush } from './job-push.mjs';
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
} from './job-read.mjs';
import { tree, setStack } from './job-relations.mjs';
import { checkJobs, jobDigest, removeSchema } from './job-set.mjs';
import { latestReview, latestRound } from './merge-policy.mjs';
import { jobNotices as notices } from './notification-query.mjs';
import { reviewContext } from './review-context.mjs';
import { outsideReview } from './review/state.mjs';
import {
  bindOperations,
  clampLimit,
  forUpdate,
  fromJson,
  parseInput,
  sqlList,
  toJson,
  whereClause,
} from './utils.mjs';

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
 * } from './types.d.ts'
 */

/** Batch the display fields for queue polls, tolerating deleted jobs.
 * @param {ServiceDeps} deps - Job store
 * @param {string[]} ids - Work and review ids */
async function mergeLabels({ store }, ids) {
  const labels = new Map();
  for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
    const chunk = ids.slice(i, i + DELETE_CHUNK);
    const rows = await store.all(
      `SELECT id,title,parent_id,metadata FROM jobs WHERE id IN ${sqlList(chunk)}`,
      chunk
    );
    for (const row of rows) {
      const verdict = fromJson(row.metadata, {}).verdict;
      labels.set(row.id, {
        title: row.title,
        parentId: row.parent_id,
        verdict: typeof verdict === 'string' ? verdict : undefined,
      });
    }
  }
  return labels;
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
  const line = scrubText(text, Infinity)
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, PROGRESS_TEXT_MAX);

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
 * @param {{ limit?: number }} [options] - How many at most
 * @returns {Promise<Job[]>} The jobs
 */
const unacked = async ({ store }, options = {}) => {
  const rows = await store.all(
    `SELECT * FROM jobs WHERE state IN ${sqlList(FINISHED_STATES)} AND finished_at IS NOT NULL
     ORDER BY finished_at DESC LIMIT ${UNACKED_SCAN_LIMIT}`,
    [...FINISHED_STATES]
  );

  return rows
    .filter(row => !fromJson(row.metadata, {}).ackedAt)
    .slice(0, clampLimit(options.limit))
    .map(toJob);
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
 * Counts the complete target set without paging or resolving names.
 *
 * @param {JobsDeps} deps - The store and projects
 * @param {z.input<typeof removeSchema> | {project?: string, state?: 'queued' | 'parked'}} input - The resolved operation
 * @returns {Promise<{count: number, expected: string}>} The confirmation snapshot
 */
const preview = async (deps, input) => {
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
  const rows = await deps.store.all(`SELECT id FROM jobs ${where}`, params);
  const ids = rows.map(row => /** @type {string} */ (row.id));

  return { count: ids.length, expected: jobDigest(ids) };
};

/**
 * Deletes the rows of finished jobs: their stored results and samples, then
 * the jobs, a chunk of ids at a time. Usage rows stay, so token and cost
 * totals do not change, and events and audit entries age out as usual.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string[]} ids - The jobs, all locked and finished
 * @returns {Promise<void>}
 */
const deleteRows = async (deps, ids) => {
  const { store } = deps;
  for (let start = 0; start < ids.length; start += DELETE_CHUNK) {
    const chunk = ids.slice(start, start + DELETE_CHUNK);
    const inChunk = sqlList(chunk);

    await store.run(
      `DELETE FROM job_results WHERE job_id IN ${inChunk}`,
      chunk
    );
    await store.run(
      `DELETE FROM samples WHERE subject_kind = 'job' AND subject_id IN ${inChunk}`,
      chunk
    );
    await store.run(
      `DELETE FROM jobs WHERE id IN ${inChunk} AND state IN ${sqlList(HISTORY_STATES)}`,
      [...chunk, ...HISTORY_STATES]
    );
  }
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
 * @param {{ idOnly?: boolean }} [options] - Require a resolved project id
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

    checkJobs(deleted, target.expected);
    await deleteRows(deps, deleted);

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
 * @returns {Promise<{ deleted: number, ids: string[] }>} The deleted job
 */
const removeOne = async (deps, id, actor) => {
  const job = await get(deps, id);

  if (!HISTORY_STATES.includes(/** @type {any} */ (job.state))) {
    throw conflict(
      `only succeeded, failed or cancelled jobs can be deleted (job ${id} is ${job.state})`
    );
  }

  const result = await remove(deps, { ids: [id] }, actor);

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
 * @returns The jobs service
 */
export const createJobsService = (deps, { projects }) =>
  bindOperations(
    { ...deps, projects },
    {
      get,
      tree,
      setStack,
      mergeLabels,
      reviewContext,
      latestReview,
      latestRound,
      list,
      notices,
      count,
      page,
      counts,
      files,
      readOutput,
      readFile,
      readResult,
      progress,
      unacked,
      ack,
      preview,
      remove,
      removeOne,
      recordPush,
      recordPullState,
    }
  );
