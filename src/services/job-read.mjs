import { hasErrorCode, notFound } from '#core/errors.mjs';
import { readTailOrGzipped } from '#core/file-tail.mjs';
import { readTextFile } from '#core/fs.mjs';
import { JOB_LOG_FILE } from '#core/paths.mjs';
import { checkNote } from '#executor/check-report.mjs';
import { named } from '#executor/landing-rule.mjs';
import { acceptanceRecorded } from '#git/queue/review-approval.mjs';
import { fromJson } from '#store/columns.mjs';
import { inProjects, sqlList, whereClause } from '#store/sql.mjs';
import { RESULT_SUMMARY_CHARS } from '#web/lib/constants.mjs';

import { tokenRevoked } from './approval-answer.mjs';
import { get as getApproval } from './approval-read.mjs';
import { JOB_STATES, OUTPUT_TAIL_LINES, SHORTER_CHECKS } from './constants.mjs';
import { toJob } from './job-model.mjs';
import { annotate, relationFilter } from './job-relations.mjs';
import { foundJobs, jobSearchAmong } from './job-search.mjs';
import { clampLimit } from './pagination.mjs';
import { withWaits } from './queue/job-waits.mjs';
import { seriesSummary } from './review/metrics.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { Job, JobPage, JobQuery, JobsDeps, JobState, ServiceDeps, SqlCondition } from './types.d.ts' */

/**
 * @param {ServiceDeps} deps - The store
 * @param {string} decisionId - What accepted the findings of a review
 * @param {string} root - The review series
 * @returns {Promise<boolean>} Whether a person's acceptance is recorded and
 * was not taken back with its token
 */
const acceptanceStands = async (deps, decisionId, root) => {
  try {
    const decision = await getApproval(deps, decisionId);
    if (!acceptanceRecorded(decision, root)) {
      return false;
    }
    if (decision.answered?.how !== 'token') {
      return true;
    }
    const revoked = await tokenRevoked(deps, decision);
    return !revoked;
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }
    return false;
  }
};

/**
 * A job by id, with its stored prompt and result fields.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The job id
 * @returns {Promise<Job>} The job
 */
export const get = async (deps, id) => {
  const { store } = deps;
  const row = await store.get('SELECT * FROM jobs WHERE id = ?', [id]);

  if (!row) {
    throw notFound(`job ${id} not found`);
  }

  const job = toJob(row);
  if (row.review_root && job.autopilot) {
    const root = await store.get(
      'SELECT review_data,review_status FROM jobs WHERE id=? AND project_id=?',
      [row.review_root, row.project_id]
    );
    if (root) {
      const data = fromJson(root.review_data, {});
      Object.assign(job.autopilot, seriesSummary(data), {
        status: root.review_status,
        ...(root.review_status === 'approved' &&
          data.reason && { reason: data.reason }),
      });
    }
  }
  const pilot = job.autopilot;
  if (pilot?.ownerDecision) {
    pilot.ownerAcceptanceConfirmed = await acceptanceStands(
      deps,
      pilot.ownerDecision,
      job.id
    );
  }
  await annotate({ store }, [job], true);
  await withWaits(store, [job]);
  return job;
};

/**
 * The WHERE conditions of a job query: states, projects, ids, parent,
 * creator, search text and the page cursors.
 *
 * @param {JobsDeps} deps - The store and projects
 * @param {JobQuery} query - The filters and cursors
 * @param {{ idOnly?: boolean }} [options] - Require a resolved project id
 * @returns {Promise<SqlCondition[] | null>} The conditions, or null when no
 * job can match (only unknown states asked for)
 */
export const conditionsOf = async ({ projects, store }, query, options) => {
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

  /** @type {SqlCondition[]} */
  const indexed = [
    states && [`state IN ${sqlList(states)}`, ...states],
    projectId && ['project_id = ?', projectId],
    inProjects('project_id', query.projectIds),
    query.ids && [`id IN ${sqlList(query.ids)}`, ...query.ids],
  ];
  const text = await jobSearchAmong(store, query.q, indexed);

  return [
    ...indexed,
    query.parentId && [
      "(parent_id = ? OR EXISTS (SELECT 1 FROM job_relations r WHERE r.job_id=jobs.id AND r.related_id=? AND r.relation IN ('parent','followUpOf')))",
      query.parentId,
      query.parentId,
    ],
    query.createdBy && ['created_by = ?', query.createdBy],
    relationFilter(query.relation),
    query.before && ['id < ?', query.before],
    query.after && ['id > ?', query.after],
    text,
  ];
};

/** The title of the job a review loop belongs to. */
const ROOT_TITLE = `(SELECT root.title FROM jobs root
       WHERE root.id = jobs.review_root AND root.project_id = jobs.project_id) AS root_title`;

/**
 * The jobs of a page with their relations, newest first.
 *
 * @param {JobsDeps} deps - The store
 * @param {Row[]} rows - The page, in the order it was read
 * @param {JobQuery} query - Its cursor
 * @returns {Promise<Job[]>} The jobs
 */
const toJobs = async (deps, rows, query) => {
  const jobs = rows.map(toJob);
  await annotate(deps, jobs);
  await withWaits(deps.store, jobs);

  return query.after ? jobs.toReversed() : jobs;
};

/**
 * The jobs a search finds and the page of them, looked up once. PostgreSQL
 * guesses how many jobs hold a text: left to itself it reads the newest jobs
 * one after another for a text that none of them has.
 *
 * @param {JobsDeps} deps - The store and projects
 * @param {JobQuery} query - Search text, filters and a page cursor
 * @param {string} q - Its search text
 * @returns {Promise<{ rows: Row[], total: number, newer: number }>} The page,
 * how many jobs match without its cursor, and how many of them are newer than
 * the page
 */
const search = async (deps, query, q) => {
  const { before, after, ...filters } = query;
  const conditions = await conditionsOf(deps, filters);

  if (!conditions) {
    return { rows: [], total: 0, newer: 0 };
  }

  const { where, params } = whereClause(conditions);
  // Without another filter, looking the hits up in `jobs` gains nothing.
  /** @type {[string, ...SqlValue[]]} */
  const [found, ...words] =
    conditions.filter(Boolean).length === 1
      ? foundJobs(deps.store, q)
      : [`SELECT id FROM jobs ${where}`, ...params];
  const cursor = whereClause([
    before && ['id < ?', before],
    after && ['id > ?', after],
  ]);
  const order = after ? 'ASC' : 'DESC';
  const rows = await deps.store.all(
    `WITH found (id) AS MATERIALIZED (${found}),
       page AS MATERIALIZED (
         SELECT id FROM found ${cursor.where} ORDER BY id ${order} LIMIT ? OFFSET ?
       ),
       counted AS (
         SELECT COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN id > (SELECT MAX(id) FROM page) THEN 1 ELSE 0 END), 0) AS newer
         FROM found
       )
     SELECT jobs.*, ${ROOT_TITLE}, counted.total AS found_total, counted.newer AS found_newer
     FROM counted LEFT JOIN page ON 1 = 1 LEFT JOIN jobs ON jobs.id = page.id
     ORDER BY jobs.id ${order}`,
    [...words, ...cursor.params, clampLimit(query.limit), query.offset ?? 0]
  );

  return {
    // The counts come in a row of their own when the page is empty.
    rows: rows.filter(row => row.id !== null),
    total: Number(rows[0]?.found_total ?? 0),
    newer: Number(rows[0]?.found_newer ?? 0),
  };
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
export const list = async (deps, query = {}) => {
  if (query.q?.trim()) {
    const { rows } = await search(deps, query, query.q);

    return toJobs(deps, rows, query);
  }

  const conditions = await conditionsOf(deps, query);

  if (!conditions) {
    return [];
  }

  const { where, params } = whereClause(conditions);
  const order = query.after ? 'ASC' : 'DESC';
  const rows = await deps.store.all(
    `SELECT jobs.*, ${ROOT_TITLE}
     FROM jobs ${where} ORDER BY id ${order} LIMIT ? OFFSET ?`,
    [...params, clampLimit(query.limit), query.offset ?? 0]
  );

  return toJobs(deps, rows, query);
};

/**
 * How many jobs match a query, cursors included.
 *
 * @param {JobsDeps} deps - The store and projects
 * @param {JobQuery} [query] - Filters and cursors; the limit is ignored
 * @returns {Promise<number>} The count
 */
export const count = async (deps, query = {}) => {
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
export const page = async (deps, query = {}) => {
  if (query.q?.trim()) {
    const { rows, total, newer } = await search(deps, query, query.q);
    const jobs = await toJobs(deps, rows, query);
    const beyond = query.after ? 0 : total;

    return { jobs, total, offset: jobs.length > 0 ? newer : beyond };
  }

  const jobs = await list(deps, query);
  const { before: _before, after: _after, limit: _limit, ...filters } = query;
  const total = await count(deps, filters);
  if (!query.before && !query.after) {
    return { jobs, total, offset: Math.min(total, query.offset ?? 0) };
  }
  const newest = jobs[0];

  if (!newest) {
    return { jobs, total, offset: query.before ? total : 0 };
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
export const counts = async ({ store }, query = {}) => {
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
export const files = ({ paths }, id) => paths.job(id);

/**
 * The last lines of a job's output.
 *
 * @param {JobsDeps} deps - The store and paths
 * @param {string} id - The job id
 * @param {{ tail?: number, follow?:boolean, before?:number,maxBytes?:number }} [options] - How many lines
 * @returns {ReturnType<typeof readTailOrGzipped>} The lines
 */
export const readOutput = (deps, id, options = {}) =>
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
export const readFile = async (deps, id, kind, options = {}) => {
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
 * The result.md of a job that has not succeeded. A review shows none, since
 * only a recorded result counts.
 *
 * @param {JobsDeps} deps - The paths
 * @param {Job} job - The job
 * @returns {Promise<string | null>} The text, or null when there is none
 */
const unrecordedResult = async ({ paths }, { id, kind, state }) => {
  if (state === 'succeeded') {
    return null;
  }

  const text = await readTextFile(paths.job(id).result);

  return text && kind === 'review' ? 'This review has no valid result.' : text;
};

/**
 * For the job page, include one lookahead character from the stored report.
 * The dashboard uses it to distinguish a cut word from a complete summary.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Job} job - The visible job
 * @returns {Promise<string | null>} The summary with any lookahead
 */
export const reportPreview = async (
  { store },
  { id, resultSummary, state }
) => {
  if (state !== 'succeeded' || resultSummary?.length !== RESULT_SUMMARY_CHARS) {
    return resultSummary;
  }

  // Match String.trim() before reading only the bounded prefix from the store.
  const whitespace =
    ' \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
  const row = await store.get(
    'SELECT SUBSTR(TRIM(text, ?), 1, ?) AS prefix FROM job_results WHERE job_id = ?',
    [whitespace, RESULT_SUMMARY_CHARS + 1, id]
  );
  const prefix = String(row?.prefix ?? '');
  if (prefix.length <= RESULT_SUMMARY_CHARS) {
    return resultSummary;
  }
  // Read through the next code point, even when it takes two code units.
  return (
    prefix.slice(0, RESULT_SUMMARY_CHARS) +
    String.fromCodePoint(
      /** @type {number} */ (prefix.codePointAt(RESULT_SUMMARY_CHARS))
    )
  );
};

/**
 * The job's result.md: what the store kept once it succeeded, else the file
 * when this node ran the job (never through a symlink the agent planted).
 *
 * @param {JobsDeps} deps - The store and paths
 * @param {string} id - The job id
 * @param {boolean} [aggregate] - Include visible child summaries for human and orchestrator reads
 * @returns {Promise<string | null>} The result, or null when there is none
 */
export const readResult = async (deps, id, aggregate = false) => {
  const job = await get(deps, id);
  const { gateChecks, targetConflicts, checksLeftOut } = job.metadata;
  const note = [
    checkNote(job.metadata.checkRuns),
    gateChecks === 'jobChecks' && `${SHORTER_CHECKS}\n\n`,
    Array.isArray(checksLeftOut) &&
      `The job left out these checks of its own run: ${checksLeftOut.join(', ')}. The merge queue decides again.\n\n`,
    job.pushSkipped &&
      "Not pushed: this project keeps branches local. Turn on pushing in the project's settings.\n\n",
    Array.isArray(targetConflicts) &&
      `Conflicts with the target in ${named(targetConflicts)}.\n\n`,
  ]
    .filter(Boolean)
    .join('');

  const text = await unrecordedResult(deps, job);
  const suffix = aggregate ? childResults(job) : '';
  if (text !== null && (text || !suffix)) {
    return note + text + suffix;
  }

  const row = await deps.store.get(
    'SELECT text FROM job_results WHERE job_id = ?',
    [id]
  );

  const body = row?.text || (suffix && job.resultSummary);
  const report = body ? note + body : note.trim();
  return report + suffix || null;
};

/**
 * Keep child output in literal Markdown blocks.
 * @param {Job} job - Parent
 * @returns {string} The Markdown section, empty without sub-jobs
 */
function childResults(job) {
  if (!job.children?.length) {
    return '';
  }
  const parts = job.children.map(child => {
    const summary = String(child.resultSummary ?? child.title).replaceAll(
      /\r?\n|\r/g,
      '\n    '
    );
    return `#${child.id} · ${child.state}\n\n    ${summary}`;
  });
  return `\n\n## Sub-jobs\n\n${parts.join('\n\n')}`;
}
