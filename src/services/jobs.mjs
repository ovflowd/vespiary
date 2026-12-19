import { z } from 'zod';

import { conflict, notFound } from '#core/errors.mjs';
import { readTailOrGzipped, readTextFile } from '#core/fs.mjs';
import { JOB_LOG_FILE } from '#core/paths.mjs';
import { scrubText } from '#services/logs.mjs';

import {
  CLEAR_EVENT_IDS,
  DELETE_CHUNK,
  FINISHED_STATES,
  HISTORY_STATES,
  JOB_STATES,
  MAX_DELETE_IDS,
  OUTPUT_TAIL_LINES,
  PROGRESS_TEXT_MAX,
  UNACKED_SCAN_LIMIT,
} from './constants.mjs';
import { toJob } from './job-model.mjs';
import { recordPullState, recordPush } from './job-push.mjs';
import { checkJobs, jobDigest } from './job-set.mjs';
import { latestReview, latestRound } from './merge-policy.mjs';
import { jobNotices as notices } from './notification-query.mjs';
import {
  bindOperations,
  clampLimit,
  forUpdate,
  fromJson,
  inProjects,
  jobSearch,
  parseInput,
  sqlList,
  toJson,
  whereClause,
} from './utils.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/**
 * @import {
 *   Actor,
 *   Job,
 *   JobPage,
 *   JobQuery,
 *   JobsDeps,
 *   JobsService,
 *   JobState,
 *   ProjectsService,
 *   ServiceDeps,
 *   SqlCondition,
 * } from './types.d.ts'
 */

/**
 * A job by id, with its stored prompt and result fields.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The job id
 * @returns {Promise<Job>} The job
 */
const get = async ({ store }, id) => {
  const row = await store.get('SELECT * FROM jobs WHERE id = ?', [id]);

  if (!row) {
    throw notFound(`job ${id} not found`);
  }

  return toJob(row);
};

/**
 * The WHERE conditions of a job query: states, projects, ids, parent,
 * creator, search text and the page cursors.
 *
 * @param {JobsDeps} deps - The projects
 * @param {JobQuery} query - The filters and cursors
 * @param {{ idOnly?: boolean }} [options] - Require a resolved project id
 * @returns {Promise<SqlCondition[] | null>} The conditions, or null when no
 * job can match (only unknown states asked for)
 */
const conditionsOf = async ({ projects }, query, options) => {
  const states =
    query.state === undefined
      ? undefined
      : [query.state].flat().filter(state => JOB_STATES.includes(state));

  if (states?.length === 0 || query.ids?.length === 0) {
    return null;
  }

  let projectId = null;

  if (query.project) {
    const project = await projects.get(query.project, options);

    projectId = project.id;
  }

  return [
    states && [`state IN ${sqlList(states)}`, ...states],
    projectId && ['project_id = ?', projectId],
    inProjects('project_id', query.projectIds),
    query.ids && [`id IN ${sqlList(query.ids)}`, ...query.ids],
    query.parentId && ['parent_id = ?', query.parentId],
    query.createdBy && ['created_by = ?', query.createdBy],
    jobSearch(query.q),
    query.before && ['id < ?', query.before],
    query.after && ['id > ?', query.after],
  ];
};

/**
 * Lists jobs, newest first. Ids grow with time, so `before` pages to older
 * jobs and `after` to newer ones; with `after` the page is the one right
 * above the cursor, not the newest jobs.
 *
 * @param {JobsDeps} deps - The store and projects
 * @param {JobQuery} [query] - Filters and a page cursor; unknown states
 * match nothing
 * @returns {Promise<Job[]>} The jobs
 */
const list = async (deps, query = {}) => {
  const conditions = await conditionsOf(deps, query);

  if (!conditions) {
    return [];
  }

  const { where, params } = whereClause(conditions);
  const order = query.after ? 'ASC' : 'DESC';
  const rows = await deps.store.all(
    `SELECT * FROM jobs ${where} ORDER BY id ${order} LIMIT ?`,
    [...params, clampLimit(query.limit)]
  );
  const jobs = rows.map(toJob);

  return query.after ? jobs.toReversed() : jobs;
};

/**
 * How many jobs match a query, cursors included.
 *
 * @param {JobsDeps} deps - The store and projects
 * @param {JobQuery} [query] - Filters and cursors; the limit is ignored
 * @returns {Promise<number>} The count
 */
const count = async (deps, query = {}) => {
  const conditions = await conditionsOf(deps, query);

  if (!conditions) {
    return 0;
  }

  const { where, params } = whereClause(conditions);
  const row = await deps.store.get(
    `SELECT COUNT(*) AS n FROM jobs ${where}`,
    params
  );

  return Number(row?.n ?? 0);
};

/**
 * A page of jobs with where it sits: how many jobs match the filters, and how
 * many of them are newer than the page.
 *
 * @param {JobsDeps} deps - The store and projects
 * @param {JobQuery} [query] - Filters, a cursor and the page size
 * @returns {Promise<JobPage>} The jobs, the total and the page's offset
 */
const page = async (deps, query = {}) => {
  const jobs = await list(deps, query);
  const { before: _before, after: _after, limit: _limit, ...filters } = query;
  const total = await count(deps, filters);
  const newest = jobs[0];

  if (!newest) {
    return { jobs, total, offset: query.before ? total : 0 };
  }

  // The first page starts at the newest job, so only a cursor needs the
  // second count.
  if (!query.before && !query.after) {
    return { jobs, total, offset: 0 };
  }

  const offset = await count(deps, { ...filters, after: newest.id });

  return { jobs, total, offset };
};

/**
 * How many jobs are in each state.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ projectIds?: readonly string[] | null }} [query] - Only jobs of
 * these projects
 * @returns {Promise<Record<JobState, number>>} Counts by state, 0 for
 * states without jobs
 */
const counts = async ({ store }, query = {}) => {
  const { where, params } = whereClause([
    inProjects('project_id', query.projectIds),
  ]);
  const rows = await store.all(
    `SELECT state, COUNT(*) AS n FROM jobs ${where} GROUP BY state`,
    params
  );
  const byState = /** @type {Record<JobState, number>} */ (
    Object.fromEntries(JOB_STATES.map(state => [state, 0]))
  );

  for (const row of rows) {
    byState[/** @type {JobState} */ (row.state)] = Number(row.n);
  }

  return byState;
};

/**
 * Where a job's files live on this node.
 *
 * @param {{ paths: Paths }} deps - The home's paths
 * @param {string} id - The job id
 * @returns {ReturnType<Paths['job']>} The job's file paths
 */
const files = ({ paths }, id) => paths.job(id);

/**
 * The last lines of a job's output.
 *
 * @param {JobsDeps} deps - The store and paths
 * @param {string} id - The job id
 * @param {{ tail?: number, follow?:boolean, before?:number,maxBytes?:number }} [options] - How many lines
 * @returns {ReturnType<typeof readTailOrGzipped>} The lines
 */
const readOutput = (deps, id, options = {}) =>
  readFile(deps, id, 'output', options);

/**
 * The last lines of one of a job's logs: its output, stderr or setup.
 *
 * @param {JobsDeps} deps - The store and paths
 * @param {string} id - The job id
 * @param {keyof typeof JOB_LOG_FILE} kind - Which log
 * @param {{ tail?: number, follow?:boolean, before?:number,maxBytes?:number }} [options] - How many lines
 * @returns {ReturnType<typeof readTailOrGzipped>} The lines
 */
const readFile = async (deps, id, kind, options = {}) => {
  await get(deps, id);

  return readTailOrGzipped(
    deps.paths.job(id)[JOB_LOG_FILE[kind]],
    options.tail ?? OUTPUT_TAIL_LINES,
    {
      follow: options.follow,
      before: options.before,
      maxBytes: options.maxBytes,
    }
  );
};

/**
 * The job's result.md: the file when this node ran the job (never through a
 * symlink the agent planted), else the copy the store keeps once it
 * succeeded.
 *
 * @param {JobsDeps} deps - The store and paths
 * @param {string} id - The job id
 * @returns {Promise<string | null>} The result, or null when there is none
 */
const readResult = async (deps, id) => {
  const job = await get(deps, id);
  const note = job.pushSkipped
    ? "Not pushed: this project keeps branches local. Turn on pushing in the project's settings.\n\n"
    : '';

  const text = await readTextFile(deps.paths.job(id).result);

  if (text !== null) {
    return note + text;
  }

  const row = await deps.store.get(
    'SELECT text FROM job_results WHERE job_id = ?',
    [id]
  );

  return row ? note + row.text : note.trim() || null;
};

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

export const bulkFields = {
  preview: z.literal(true).optional(),
  expected: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
};

export const removeSchema = z.union([
  z.strictObject({
    ...bulkFields,
    ids: z.array(z.string().min(1).max(100)).min(1).max(MAX_DELETE_IDS),
  }),
  // A filter delete needs `all: true`, so a client that sends an empty body
  // by mistake cannot wipe the whole history.
  z.strictObject({
    ...bulkFields,
    all: z.literal(true),
    project: z.string().min(1).optional(),
    state: z
      .union([z.enum(HISTORY_STATES), z.array(z.enum(HISTORY_STATES)).min(1)])
      .optional(),
  }),
]);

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
          state:
            'all' in input
              ? [input.state ?? HISTORY_STATES].flat()
              : (input.state ?? 'queued'),
        };
  const conditions = await conditionsOf(deps, query, { idOnly: true });
  const { where, params } = whereClause(conditions ?? []);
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
const deleteRows = async ({ store }, ids) => {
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
    },
    options
  );
  const ids = 'ids' in target ? [...new Set(target.ids)] : [];
  const { where, params } = whereClause([
    ...(conditions ?? []),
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
