import { laneBases, laneFor, policyFor } from '#git/queue/policy.mjs';
import { group } from '#git/queue/summary.mjs';
import { fromJson } from '#store/columns.mjs';
import { inProjects, sqlList, whereClause } from '#store/sql.mjs';

import { ACTIVE_STATES, TASK_STATES } from '../constants.mjs';
import { createKvService } from '../kv.mjs';
import { seesProject } from '../read-scope.mjs';
import {
  activeSeries,
  manualReviewStatuses,
  resumable,
} from '../review/state.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { Entry, Lane } from '#git/queue/merge.mjs' */
/** @import { Project, ServiceDeps } from '../types.d.ts' */
/** @typedef {ServiceDeps & Pick<IssueDeps, 'projects' | 'settings'>} QueueReader */
/** @import { IssueDeps, IssueSummary, Landing, Task, TaskPage, TaskQuery, TaskState } from './types.d.ts' */

/** @typedef {Landing | 'gone' | 'unknown'} Place */
/** @typedef {Map<string, Place[]>} Places Where a project's work is in its merge queues, by job */
/** @typedef {{ state: TaskState, landed: boolean | null, landing: Landing | null, undecided?: boolean }} Standing */
/** @typedef {{ issues: IssueSummary[], rows: Row[], works: Set<Row>, chosen: boolean }} Linked */

/** The linked jobs one request reads, newest first. */
const MAX_LINKED_JOBS = 1000;

/** The jobs a task names; `jobCount` has them all. */
const MAX_SHOWN_JOBS = 5;

const busy = new Set(['queued', ...ACTIVE_STATES]);
const landed = new Set(['landed', 'landed-equivalent']);
/** The queue could not tell whether these landed. */
const unverified = new Set(['unknown: verify', 'needs verification']);

/** What counts when work is in the queues of several base branches. */
const LANDINGS = /** @type {const} */ ([
  'moving',
  'undecided',
  'paused',
  'unverified',
  'failed',
  'landed',
]);

/** Review states in which nothing goes on until somebody decides or resumes. */
const undecided = new Set([
  ...resumable,
  'needs owner',
  'needs owner decision',
]);
const reviewing = new Set(activeSeries).difference(undecided);

/** The queue no longer has this work itself. */
const left = new Set(['gone', 'unknown']);

/**
 * What a task needs of a job. Prompts and review rounds stay out: they are
 * most of a row.
 */
const COLUMNS = `id, project_id, title, kind, mode, parent_id, state,
  created_by, updated_at, review_root, review_status`;

/**
 * Whether a job has the commits of its parent. One queued before the parent had
 * a branch starts at the target, unless it names that branch as its base, and
 * one that started before the parent was done lacks what came later. A start is
 * recorded after the checkout, so a parent that finishes in between counts all
 * the same. Recording it can fail, so the time the job was queued stands in for
 * it. Of a deleted parent only the relation is left.
 */
const CONTINUES = `EXISTS (
  SELECT 1 FROM job_relations r LEFT JOIN jobs source ON source.id = r.related_id
  WHERE r.job_id = jobs.id AND (r.relation = 'fixOf' OR
      (r.relation = 'parent' AND source.branch = jobs.base_ref))
    AND (source.id IS NULL OR source.finished_at <=
      COALESCE(jobs.started_at, jobs.created_at))) AS continues`;

/**
 * The newest jobs that name an issue, and whether there are older ones. A
 * rerun of a job without links stores an empty list, which does not count.
 *
 * @param {ServiceDeps} deps - The store
 * @param {readonly string[] | null} scope - Readable projects
 * @returns {Promise<{ rows: Row[], truncated: boolean }>} The jobs
 */
const linkedJobs = async ({ store }, scope) => {
  const { where, params } = whereClause([
    [
      store.driver === 'postgres'
        ? "jsonb_array_length(issue_links -> 'issues') > 0"
        : "json_array_length(issue_links, '$.issues') > 0",
    ],
    inProjects('project_id', scope),
  ]);
  const rows = await store.all(
    `SELECT ${COLUMNS}, issue_links FROM jobs ${where} ORDER BY id DESC LIMIT ?`,
    [...params, MAX_LINKED_JOBS + 1]
  );

  return {
    rows: rows.slice(0, MAX_LINKED_JOBS),
    truncated: rows.length > MAX_LINKED_JOBS,
  };
};

/**
 * The job whose outcome a review, an automatic fix or a job of the merge queue
 * is a step of. Anything else, a manual fix included, stands for itself: it
 * has its own review and its own place in the queue.
 *
 * @param {Row} row - The job
 * @returns {string | null} The job it serves
 */
const servedBy = row =>
  row.review_root ??
  (row.kind === 'review' || row.created_by === 'merge-queue'
    ? row.parent_id
    : null);

/**
 * The job that one got its first commits from.
 *
 * @param {Row} row - The job
 * @returns {string | null} That job, which may be deleted, or null when it
 * started at the target
 */
const builtOn = row => servedBy(row) ?? (row.continues ? row.parent_id : null);

/**
 * Loads jobs by id, without their links: SQLite reads through all review
 * rounds to get to those.
 *
 * @param {ServiceDeps} deps - The store
 * @param {SqlValue[]} ids - The jobs
 * @returns {Promise<Row[]>} Those that were not deleted
 */
const jobsById = async ({ store }, ids) =>
  ids.length > 0
    ? store.all(
        `SELECT ${COLUMNS}, ${CONTINUES} FROM jobs WHERE id IN ${sqlList(ids)}`,
        ids
      )
    : [];

/**
 * Loads the jobs that some lead back to.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Row[]} rows - The jobs
 * @param {(row: Row) => string | null} before - The job one leads back to
 * @returns {Promise<(row: Row) => Row[]>} Lists a job and those it leads back
 * to, as far as they were not deleted and are in the same project
 */
const lineFinder = async (deps, rows, before) => {
  const known = new Map(rows.map(row => [row.id, row]));
  let batch = rows;

  while (batch.length > 0) {
    const ids = [...new Set(batch.map(before))].filter(
      id => id !== null && !known.has(id)
    );
    batch = await jobsById(deps, ids);

    for (const row of batch) {
      known.set(row.id, row);
    }
  }

  return row => {
    const line = new Set([row]);

    // This also visits what it adds.
    for (const job of line) {
      const next = known.get(before(job));

      if (next && next.project_id === row.project_id) {
        line.add(next);
      }
    }

    return [...line];
  };
};

/**
 * Loads the jobs that some are a step of.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Row[]} rows - The jobs
 * @returns {Promise<(row: Row) => Row>} Finds the work a job belongs to
 */
const workFinder = async (deps, rows) => {
  const lineOf = await lineFinder(deps, rows, servedBy);

  return row => lineOf(row).at(-1) ?? row;
};

/**
 * What a merge queue says about the work in an entry.
 *
 * @param {Lane} lane - The queue
 * @param {Entry} entry - The entry
 * @returns {Place} Where the work is
 */
const placeOf = (lane, entry) => {
  if (landed.has(entry.state)) {
    return 'landed';
  }

  const place = group(entry);

  if (place === 'Retired') {
    return 'gone';
  }

  if (place === 'Failed') {
    return unverified.has(entry.state) ? 'unverified' : 'failed';
  }

  if (entry.state === 'needs decision') {
    return 'undecided';
  }

  // A paused queue moves nothing until somebody resumes it.
  return lane.paused ? 'paused' : 'moving';
};

/**
 * Marks the work nobody can tell about. Only a job itself says whose commits it
 * has, so once one was deleted, any older work of its series may have landed
 * with it.
 *
 * @param {{ id: string, series?: string, place: Place }[]} held - The entries
 * @param {Map<string, Row[]>} lines - The jobs whose commits each one has
 * @returns {{ id: string, place: Place }[]} Where each entry's work is
 */
const markUntold = (held, lines) => {
  /** @type {Map<string, string>} The newest deleted job by series */
  const deleted = new Map();

  for (const { id, series = id, place } of held) {
    const last = lines.get(id)?.at(-1);
    const missing = last ? builtOn(last) : id;

    if (
      place === 'landed' &&
      missing &&
      missing > (deleted.get(series) ?? '')
    ) {
      deleted.set(series, missing);
    }
  }

  /** @type {{ id: string, place: Place }[]} */
  const entries = held.map(({ id, series = id, place }) => ({
    id,
    place:
      place === 'gone' && id < (deleted.get(series) ?? '') ? 'unknown' : place,
  }));

  // The first job of a series may never have been in the queue itself.
  for (const id of deleted.keys()) {
    entries.push({ id, place: 'unknown' });
  }

  return entries;
};

/**
 * What a project's merge queues have. A new remote starts a new queue and leaves
 * the old one behind, as every changed rule did in 0.3, so of old ones only what
 * was over by then counts.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Lane[]} lanes - The project's queues
 * @param {Set<string>} current - The keys of those in use
 * @returns {Promise<{ entries: { id: string, place: Place }[], jobs: Row[], lines: Map<string, Row[]> }>}
 * Where each entry's work is, the jobs that were not deleted, and for each of
 * these the ones whose commits it has
 */
const entriesOf = async (deps, lanes, current) => {
  const held = lanes.flatMap(lane =>
    lane.entries
      .map(entry => ({ ...entry, place: placeOf(lane, entry) }))
      .filter(
        ({ place }) =>
          current.has(lane.key) || place === 'landed' || place === 'gone'
      )
  );
  const jobs = await jobsById(
    deps,
    held.map(({ id }) => id)
  );
  // What replaced work in the queue need not have its commits: two jobs can
  // continue the same one, a read-only job in between passes none on, and a job
  // can start before the one it follows is done.
  const lineOf = await lineFinder(deps, jobs, builtOn);
  const lines = new Map(jobs.map(job => [job.id, lineOf(job)]));

  return { entries: markUntold(held, lines), jobs, lines };
};

/**
 * Where each job stands in a project's merge queues, one per base branch.
 *
 * @param {QueueReader} deps - The store and settings
 * @param {Project} project - The project
 * @param {Lane[]} lanes - Every stored queue
 * @returns {Promise<Places | null>} The places, or null for a project
 * without a merge queue
 */
const placesOf = async (deps, project, lanes) => {
  const { settings } = deps;
  const ctx = { services: { settings, kv: createKvService(deps) } };
  const policy = await policyFor(ctx, project);
  const { enabled } = policy;
  // A queue kept for its entries still has a place for them.
  const bases = laneBases(policy);

  if (
    !enabled ||
    bases.length === 0 ||
    project.sourceKind !== 'git' ||
    !project.pushBranches
  ) {
    return null;
  }

  const current = new Set();

  for (const base of bases) {
    const { key, formerKey } = await laneFor(ctx, project, base);

    current.add(key);
    // Before adoption, the 0.3 key still identifies this remote and policy.
    current.add(formerKey);
  }

  const { entries, jobs, lines } = await entriesOf(
    deps,
    lanes.filter(lane => lane.project === project.id),
    current
  );
  // The queue holds the last fix of a series, or its own repair of that.
  const workOf = await workFinder(deps, jobs);
  const works = new Map(jobs.map(job => [job.id, workOf(job).id]));
  /** @type {Places} */
  const places = new Map();

  for (const [work, own] of Map.groupBy(
    entries,
    ({ id }) => works.get(id) ?? id
  )) {
    places.set(
      work,
      own.map(({ place }) => place)
    );
  }

  // Work that is not in the queue itself goes by the jobs built on it, and
  // landed once any of those did.
  const carried = entries.flatMap(({ id, place }) =>
    (lines.get(id) ?? []).map(job => ({ id: job.id, place }))
  );

  for (const [id, later] of Map.groupBy(carried, job => job.id)) {
    const own = places.get(id) ?? [];

    if (own.every(place => left.has(place))) {
      const all = [...own, ...later.map(({ place }) => place)];

      places.set(id, all.includes('landed') ? ['landed'] : all);
    }
  }

  return places;
};

/**
 * Where work stands in the merge queues of the projects some jobs are in.
 *
 * @param {QueueReader} deps - Projects, settings and the store
 * @param {Row[]} works - The jobs
 * @returns {Promise<Map<string, Places | null>>} The places by project
 */
export const queuePlaces = async (deps, works) => {
  const kv = createKvService(deps);
  const wanted = new Set(works.map(work => work.project_id));
  const projects = await deps.projects.list();
  /** @type {Lane[]} */
  const lanes = [];
  const keys = await kv.keys('merge.queue');

  for (const key of keys) {
    const lane = await kv.get('merge.queue', key);

    lanes.push(lane);
  }

  const places = new Map();

  for (const project of projects.filter(({ id }) => wanted.has(id))) {
    const own = await placesOf(deps, project, lanes);

    places.set(project.id, own);
  }

  return places;
};

/**
 * Whether finished work that no queue landed counts as not landed.
 *
 * @param {Row} work - The job that stands for it
 * @param {Places | null} places - Its project's merge queues
 * @returns {false | null} Null when no queue has a part in it or nobody can tell
 */
const unlanded = (work, places) =>
  places && work.mode === 'rw' && !places.get(work.id)?.includes('unknown')
    ? false
    : null;

/**
 * How far one piece of work got.
 *
 * @param {Row} work - The job that stands for it
 * @param {Places | null} places - Its project's merge queues
 * @returns {Standing} Its state, where the queue has it, and whether it waits
 * for somebody
 */
export const standingOf = (work, places) => {
  // Where work was that goes on again, as in a new review, says nothing.
  if (busy.has(work.state) || reviewing.has(work.review_status)) {
    return { state: 'in-progress', landed: null, landing: null };
  }

  const at = places?.get(work.id) ?? [];
  const landing = LANDINGS.find(place => at.includes(place)) ?? null;

  if (landing === 'moving') {
    return { state: 'in-progress', landed: null, landing };
  }

  // This comes before the review: deleting the landed branch dismisses it.
  if (landing === 'landed') {
    return { state: 'finished', landed: true, landing };
  }

  if (landing) {
    const waits = landing === 'undecided' || landing === 'paused';

    return {
      state: 'needs-attention',
      landed: null,
      landing,
      undecided: waits,
    };
  }

  if (undecided.has(work.review_status)) {
    return {
      state: 'needs-attention',
      landed: null,
      landing,
      undecided: true,
    };
  }

  if (
    work.state !== 'succeeded' ||
    manualReviewStatuses.includes(work.review_status)
  ) {
    return { state: 'needs-attention', landed: null, landing };
  }

  return { state: 'finished', landed: unlanded(work, places), landing };
};

/**
 * Gathers the jobs of each issue. The key has no Git account in it, so
 * connecting the account again does not split a task.
 *
 * @param {Row[]} rows - The linked jobs, newest first
 * @param {readonly string[] | null} scope - Readable projects
 * @param {(row: Row) => Row} workOf - Finds the work a job belongs to
 * @returns {Linked[]} The issues at least one job was given
 */
const gather = (rows, scope, workOf) => {
  /** @type {Map<string, Linked>} */
  const byIssue = new Map();

  for (const row of rows) {
    /** @type {IssueSummary[]} */
    const issues = fromJson(row.issue_links, { issues: [] }).issues;

    for (const issue of issues) {
      if (issue.kind !== 'issue' || !seesProject(scope, issue.projectId)) {
        continue;
      }

      const key = JSON.stringify([issue.projectId, issue.url]);
      const linked = byIssue.get(key) ?? {
        issues: [],
        rows: [],
        works: new Set(),
        chosen: false,
      };

      byIssue.set(key, linked);
      linked.issues.push(issue);
      linked.rows.push(row);
      linked.works.add(workOf(row));
      linked.chosen ||= !issue.discovered;
    }
  }

  return [...byIssue.values()].filter(({ chosen }) => chosen);
};

/**
 * Whether an issue's number, address or one of its jobs' titles contains the
 * text. Its own title is not stored, so it cannot be searched.
 *
 * @param {Linked} linked - The issue and its jobs
 * @param {string} text - What to look for
 * @returns {boolean} True when one does
 */
const matches = ({ issues: [issue], works }, text) =>
  [`#${issue.key}`, issue.url, ...[...works].map(work => work.title)].some(
    value => value.toLowerCase().includes(text.toLowerCase())
  );

/**
 * The task of an issue.
 *
 * @param {Linked} linked - The issue and its jobs
 * @param {Map<string, Places | null>} places - Merge queue places by project
 * @returns {Task} The task
 */
const toTask = ({ issues, rows, works }, places) => {
  const [{ projectId, key, url }] = issues;
  const jobs = [...works]
    .toSorted((a, b) => Number(a.id < b.id) - Number(a.id > b.id))
    .map(work => ({
      work,
      standing: standingOf(work, places.get(work.project_id) ?? null),
    }));
  const moving = jobs.find(({ standing }) => standing.state === 'in-progress');
  const active = Boolean(moving) || rows.some(row => busy.has(row.state));
  // Newer work does not make a decision that somebody still has to make.
  const main =
    moving ?? jobs.find(({ standing }) => standing.undecided) ?? jobs[0];

  return {
    projectId,
    key,
    url,
    state: active ? 'in-progress' : main.standing.state,
    landed: active ? null : main.standing.landed,
    jobs: [main, ...jobs.filter(job => job !== main)]
      .slice(0, MAX_SHOWN_JOBS)
      .map(({ work, standing }) => ({
        id: work.id,
        title: work.title,
        state: work.state,
        reviewStatus: work.review_status ?? null,
        landing: standing.landing,
      })),
    jobCount: jobs.length,
    lastActivityAt: Math.max(
      ...[...rows, ...works].map(row => Number(row.updated_at))
    ),
    links: { issues },
  };
};

/**
 * The issues that jobs were given, each with how far the work on it got. All
 * of it comes from Vespiary's own records, so filtering and counting never
 * wait for a Git host.
 *
 * @param {IssueDeps} deps - The store, projects and settings
 * @param {TaskQuery} query - Readable projects, filters and the page
 * @returns {Promise<TaskPage>} The page, by latest activity
 */
export const tasks = async (
  deps,
  { scope, project, state, q, offset = 0, limit = 25 }
) => {
  const { rows, truncated } = await linkedJobs(deps, scope);
  const workOf = await workFinder(deps, rows);
  const places = await queuePlaces(deps, rows);
  const found = gather(rows, scope, workOf)
    .filter(({ issues }) => !project || issues[0].projectId === project)
    .filter(linked => !q || matches(linked, q))
    .map(linked => toTask(linked, places));
  const byState = Object.groupBy(found, task => task.state);
  const selected = (state ? (byState[state] ?? []) : found).toSorted(
    (a, b) => b.lastActivityAt - a.lastActivityAt || a.url.localeCompare(b.url)
  );

  return {
    tasks: selected.slice(offset, offset + limit),
    total: selected.length,
    offset: Math.min(offset, selected.length),
    counts: /** @type {Record<TaskState, number>} */ (
      Object.fromEntries(
        TASK_STATES.map(name => [name, byState[name]?.length ?? 0])
      )
    ),
    truncated,
  };
};
