import { notFound } from '#core/errors.mjs';
import { readTailOrGzipped, readTextFile } from '#core/fs.mjs';

import {
  FINISHED_STATES,
  JOB_STATES,
  OUTPUT_TAIL_LINES,
  PROGRESS_TEXT_MAX,
  UNACKED_SCAN_LIMIT,
} from './constants.mjs';
import { toJob } from './job-model.mjs';
import {
  bindOperations,
  clampLimit,
  forUpdate,
  fromJson,
  sqlList,
  toJson,
  whereClause,
} from './utils.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/**
 * @import {
 *   Actor,
 *   Job,
 *   JobQuery,
 *   JobsDeps,
 *   JobsService,
 *   JobState,
 *   ProjectsService,
 *   ServiceDeps,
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
 * Lists jobs, newest first.
 *
 * @param {JobsDeps} deps - The store and projects
 * @param {JobQuery} [query] - Filters and a page cursor; unknown states
 * match nothing
 * @returns {Promise<Job[]>} The jobs
 */
const list = async ({ store, projects }, query = {}) => {
  const states =
    query.state === undefined
      ? undefined
      : [query.state].flat().filter(state => JOB_STATES.includes(state));

  if (states?.length === 0) {
    return [];
  }

  let projectId = null;

  if (query.project) {
    const project = await projects.get(query.project);

    projectId = project.id;
  }

  const { where, params } = whereClause([
    states && [`state IN ${sqlList(states)}`, ...states],
    projectId && ['project_id = ?', projectId],
    query.parentId && ['parent_id = ?', query.parentId],
    query.createdBy && ['created_by = ?', query.createdBy],
    query.before && ['id < ?', query.before],
  ]);
  const rows = await store.all(
    `SELECT * FROM jobs ${where} ORDER BY id DESC LIMIT ?`,
    [...params, clampLimit(query.limit)]
  );

  return rows.map(toJob);
};

/**
 * How many jobs are in each state.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Record<JobState, number>>} Counts by state, 0 for
 * states without jobs
 */
const counts = async ({ store }) => {
  const rows = await store.all(
    'SELECT state, COUNT(*) AS n FROM jobs GROUP BY state'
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
 * @param {{ tail?: number }} [options] - How many lines
 * @returns {ReturnType<typeof readTailOrGzipped>} The lines
 */
const readOutput = async (deps, id, options = {}) => {
  await get(deps, id);

  return readTailOrGzipped(
    deps.paths.job(id).output,
    options.tail ?? OUTPUT_TAIL_LINES
  );
};

/**
 * The last lines of a job's stderr log.
 *
 * @param {JobsDeps} deps - The store and paths
 * @param {string} id - The job id
 * @param {{ tail?: number }} [options] - How many lines
 * @returns {ReturnType<typeof readTailOrGzipped>} The lines
 */
const readLog = async (deps, id, options = {}) => {
  await get(deps, id);

  return readTailOrGzipped(
    deps.paths.job(id).stderr,
    options.tail ?? OUTPUT_TAIL_LINES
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
  await get(deps, id);

  const text = await readTextFile(deps.paths.job(id).result);

  if (text !== null) {
    return text;
  }

  const row = await deps.store.get(
    'SELECT text FROM job_results WHERE job_id = ?',
    [id]
  );

  return row?.text ?? null;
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
  const line = text.replaceAll(/\s+/g, ' ').trim().slice(0, PROGRESS_TEXT_MAX);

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
      list,
      counts,
      files,
      readOutput,
      readLog,
      readResult,
      progress,
      unacked,
      ack,
    }
  );
