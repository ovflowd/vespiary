import { fromJson } from '#store/columns.mjs';
import { inProjects, sqlList, whereClause } from '#store/sql.mjs';

import { QUEUE_LIST_LIMIT, QUEUE_STATES } from '../constants.mjs';
import { toJob } from '../job-model.mjs';
import { annotate, relationFilter } from '../job-relations.mjs';
import { jobSearch } from '../job-search.mjs';
import { seriesSummary } from '../review/metrics.mjs';
import { queueCursor } from './cursor.mjs';
import { withWaits } from './job-waits.mjs';
import { reviewStopped } from './review-stop.mjs';
import { queuedOrder } from './rows.mjs';
/** @import {Row, SqlValue} from '#store/types.d.ts' */
/** @import {JobState,Job,QueueDeps} from '../types.d.ts' */
/**
 * @typedef {{ state?: JobState | JobState[], project?: string, projectIds?: readonly string[] | null, q?: string, relation?:string, after?:string, limit?:number }} QueueFilters
 */

/**
 * Reads the default scheduling snapshot for internal callers.
 * @param {QueueDeps} deps - Queue services
 * @param {QueueFilters} [query] - Scope and filters
 * @returns {Promise<(Job & { position?: number, reviewStopped?: true })[]>} Matching jobs
 */
export const list = async (deps, query = {}) => {
  const result = await page(deps, query);
  return result.jobs;
};

/**
 * The providers of the queued jobs, without working out why each one waits.
 *
 * @param {QueueDeps} deps - The store
 * @returns {Promise<Set<string>>} Their names
 */
export const queuedProviders = async ({ store }) => {
  const rows = await store.all(
    "SELECT DISTINCT provider FROM jobs WHERE state = 'queued'"
  );

  return new Set(rows.map(row => String(row.provider)));
};

/**
 * The queue view: jobs a node holds first, then queued jobs in scheduling
 * order, then parked ones; queued jobs except stopped reviews carry their 1-based position. With
 * `projectIds` it is the queue of those projects alone, positions included,
 * so it tells nothing of the jobs of others. A search keeps the positions
 * the jobs have in the whole queue.
 *
 * @param {QueueDeps} deps - The store and projects
 * @param {QueueFilters} [query] - Filters and last job seen in scheduling order
 * @returns {Promise<{ jobs: (Job & { position?: number; reviewStopped?: true; })[]; next: string | null; total: number; waiting: number; }>} A page and counts for actions covering the entire selection
 */
export const page = async (deps, query = {}) => {
  const states =
    query.state === undefined ? [...QUEUE_STATES] : [query.state].flat();
  let projectId = null;

  if (query.project) {
    const project = await deps.projects.get(query.project);

    projectId = project.id;
  }

  const { where, params } = whereClause([
    [`state IN ${sqlList(states)}`, ...states],
    projectId && ['project_id = ?', projectId],
    inProjects('project_id', query.projectIds),
    jobSearch(query.q),
    relationFilter(query.relation),
  ]);
  const limit = query.limit ?? QUEUE_LIST_LIMIT;
  const { key, encode } = queueCursor(query, states, projectId);
  const waitingState = query.state === 'parked' ? 'parked' : 'queued';
  // Count the whole selection before seeking past the saved scheduling key.
  const rows = await deps.store.all(
    `WITH ranked AS (
       SELECT id, CASE state WHEN 'queued' THEN 1 WHEN 'parked' THEN 2 ELSE 0 END AS bucket,
         COUNT(*) OVER () AS matched,
         SUM(CASE WHEN state = ? THEN 1 ELSE 0 END) OVER () AS waiting
       FROM jobs ${where}
     )
     SELECT jobs.*, root.title AS root_title, root.review_status AS loop_status,root.review_data AS loop_data, ranked.matched, ranked.waiting, ranked.bucket
     FROM ranked JOIN jobs ON jobs.id = ranked.id LEFT JOIN jobs root ON root.id=jobs.review_root AND root.project_id=jobs.project_id
     ${key.length ? 'WHERE (bucket, -jobs.priority, jobs.rank, jobs.created_at, jobs.id) > (?, ?, ?, ?, ?)' : ''}
     ORDER BY bucket, jobs.priority DESC, jobs.rank, jobs.created_at, jobs.id LIMIT ?`,
    [waitingState, ...params, ...key, limit + 1]
  );
  const counts = await pageCounts(deps, rows.at(0), key.length > 0, {
    where,
    params: [waitingState, ...params],
  });
  const more = rows.length > limit;
  if (more) {
    rows.pop();
  }
  const jobs = await positioned(deps, rows, query);
  await annotate(deps, jobs);
  await withWaits(deps.store, jobs);
  const last = rows.at(-1);
  return {
    jobs,
    ...counts,
    next: last && more ? encode(last) : null,
  };
};

/** An empty continuation has no row carrying the window counts.
 * @param {QueueDeps} deps - Queue services
 * @param {Row|undefined} row - First row of this page
 * @param {boolean} continuation - Whether the page skips earlier jobs
 * @param {{where: string, params: SqlValue[]}} selection - Filters and waiting state
 * @returns {Promise<{ total: number, waiting: number }>} Counts over the whole
 * selection, not just this page.
 */
const pageCounts = async (deps, row, continuation, { where, params }) => {
  let counts = row;
  if (!counts && continuation) {
    counts = await deps.store.get(
      `SELECT COUNT(*) AS matched, SUM(CASE WHEN state = ? THEN 1 ELSE 0 END) AS waiting
       FROM jobs ${where}`,
      params
    );
  }
  return {
    total: Number(counts?.matched ?? 0),
    waiting: Number(counts?.waiting ?? 0),
  };
};

/**
 * Positions use the whole visible queue, even when a search narrows a page.
 * @param {QueueDeps} deps - Queue services
 * @param {Row[]} rows - One page
 * @param {QueueFilters} query - Caller scope
 * @returns {Promise<(Job & { position?: number, reviewStopped?: true })[]>} Ranked jobs
 */
const positioned = async (deps, rows, query) => {
  const allQueued = await queuedOrder(deps);
  const queued = query.projectIds
    ? allQueued.filter(row =>
        query.projectIds?.includes(/** @type {string} */ (row.project_id))
      )
    : allQueued;
  const reviews = new Map();
  for (const row of [...queued, ...rows]) {
    if (row.kind === 'review' && !reviews.has(row.id)) {
      const stopped = await reviewStopped(deps, row.kind, String(row.id));
      reviews.set(row.id, stopped);
    }
  }
  const ranked = queued.filter(row => !reviews.get(row.id));
  const order = new Map(ranked.map((row, index) => [row.id, index + 1]));

  return rows.map(row => {
    const job = toJob(row);
    if (job.autopilot && row.loop_status) {
      const data = fromJson(row.loop_data, {});
      Object.assign(job.autopilot, seriesSummary(data), {
        automatic: data.automatic,
        status: row.loop_status,
      });
    }
    const position = order.get(job.id);

    const stopped = reviews.get(job.id);
    return {
      ...job,
      position,
      ...(stopped && { reviewStopped: /** @type {const} */ (true) }),
    };
  });
};
