/** How far a task is. Nobody sets that: its jobs say it. */

import { scrubText } from '#core/scrub.mjs';
import { onOneLine } from '#core/text.mjs';
import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { ACTIVE_STATES } from '../constants.mjs';
import { queuePlaces, standingOf } from '../issues/tasks.mjs';
import { workStates } from '../review/followup-work.mjs';
import { manualReviewStatuses } from '../review/state.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Work } from '../review/followup-work.mjs' */
/** @import { PlannedTask, TaskDeps, TaskProgress } from './types.d.ts' */
/** @typedef {{ state: TaskProgress, reason: string | null, workId: string | null, startable: boolean }} Standing */
/** @typedef {Pick<PlannedTask, 'id' | 'projectId' | 'stage' | 'personId' | 'jobId'>} Placed What of a task says how far it is */

/** The start of why a task with a failed job waits. */
export const FAILED = 'Its job failed';

const BUSY = new Set(['queued', ...ACTIVE_STATES]);
/** A job in one of these can still go on by itself or be resumed. */
const UNOVER = new Set([...BUSY, 'parked', 'succeeded']);

/** How much of a failed job's error a task says. */
const ERROR_MAX = 200;

/** Why a job that is over did not get its work done. */
const ENDED = /** @type {Record<string, string>} */ ({
  cancelled: 'Its job was cancelled.',
  parked: 'Its job is parked.',
});

/** Why the merge queue holds finished work. */
const HELD = /** @type {Record<string, string>} */ ({
  undecided: 'Its landing waits for a decision.',
  paused: 'The merge queue is paused.',
  unverified: 'Nobody can tell whether it landed.',
  failed: 'It could not land.',
});

/**
 * The jobs of each task, oldest first: those since its last Start, and those
 * somebody linked.
 *
 * @param {TaskDeps} deps - The store
 * @param {Placed[]} tasks - The tasks
 * @returns {Promise<Map<string, Row[]>>} The jobs by task
 */
export const runsOf = async ({ store }, tasks) => {
  if (tasks.length === 0) {
    return new Map();
  }

  const byId = new Map(tasks.map(task => [task.id, task]));
  const rows = await store.all(
    `SELECT id, project_id, task_id, task_linked, title, kind, mode, state,
       parent_id, created_by, review_root, review_status, metadata, error,
       EXISTS (SELECT 1 FROM job_relations r
         WHERE r.job_id = jobs.id AND r.relation = 'parent') AS child
     FROM jobs WHERE task_id IN ${sqlList([...byId.keys()])} ORDER BY id`,
    [...byId.keys()]
  );
  const own = rows.filter(row => {
    const task = byId.get(String(row.task_id));

    return (
      task &&
      row.project_id === task.projectId &&
      (Boolean(row.task_linked) ||
        (task.jobId !== null && String(row.id) >= task.jobId))
    );
  });

  return Map.groupBy(own, row => String(row.task_id));
};

/**
 * Whether a job stands for itself: reviews, the fixes of a review loop, jobs of
 * the merge queue and sub-jobs serve another one.
 *
 * @param {Row} job - A job of a task
 * @returns {boolean} True when its outcome is the task's
 */
export const standsForItself = job =>
  job.kind === 'agent' &&
  !job.child &&
  (job.review_root === null || job.review_root === job.id) &&
  job.created_by !== 'merge-queue';

/**
 * The newest job that changes files says it, since only those can land. A
 * read-only job says it where there is no other.
 *
 * @param {Row[]} runs - The jobs of a task
 * @returns {Row | undefined} The one whose outcome is the task's
 */
const mainOf = runs =>
  runs.findLast(job => standsForItself(job) && job.mode === 'rw') ??
  runs.findLast(standsForItself);

/**
 * The merge queue's own jobs replay, check and repair work that it lands under
 * that work's name, so they never land by themselves.
 *
 * @param {Row} job - A sub-job
 * @returns {boolean} Whether it finished with commits of its own
 */
const wroteCommits = job =>
  Boolean(job.child) &&
  job.created_by !== 'merge-queue' &&
  job.mode === 'rw' &&
  job.state === 'succeeded' &&
  Boolean(fromJson(job.metadata, {}).commit);

/**
 * Whether a task can be started: it never was, or all that came of that failed,
 * was cancelled or was deleted.
 *
 * @param {Placed} task - The task
 * @param {Row[]} runs - Its jobs
 * @returns {boolean} True when a new job would not do the same work twice
 */
export const startable = (task, runs) =>
  task.stage === 'open' &&
  !task.personId &&
  runs.every(job => !UNOVER.has(String(job.state)));

/**
 * @param {Row[]} live - Jobs at work
 * @returns {TaskProgress} What they are doing
 */
const atWork = live => {
  if (live.every(job => job.created_by === 'merge-queue')) {
    return 'landing';
  }

  if (live.some(job => job.kind === 'review')) {
    return 'review';
  }

  return live.every(job => job.state === 'queued') ? 'queued' : 'running';
};

/**
 * @param {Row} job - A failed job
 * @returns {string} That it failed, and what it said went wrong
 */
const failureOf = ({ error }) => {
  const words = error ? onOneLine(scrubText(String(error), ERROR_MAX)) : '';

  return words ? `${FAILED}: ${words}` : `${FAILED}.`;
};

/**
 * Why finished work, or work that stopped, waits for somebody.
 *
 * @param {Row} job - The job whose outcome is the task's
 * @param {ReturnType<typeof standingOf>} at - Where its work is
 * @param {Work | undefined} work - What became of it
 * @returns {string} One sentence
 */
const waitsBecause = (job, at, work) => {
  if (job.state === 'failed') {
    return failureOf(job);
  }

  const ended = ENDED[String(job.state)] ?? HELD[at.landing ?? ''];

  if (ended) {
    return ended;
  }

  if (at.undecided) {
    return 'Its review waits for a decision.';
  }

  if (manualReviewStatuses.includes(String(job.review_status))) {
    return 'Its review did not approve it.';
  }

  if (work?.state === 'ended') {
    return `${work.reason}.`;
  }

  return fromJson(job.metadata, {}).pullRequest?.state === 'open'
    ? 'Its pull request is not merged yet.'
    : 'Nothing has landed it yet.';
};

/**
 * @param {Row[]} runs - The jobs of a started task
 * @param {Map<string, Work>} works - What became of their work
 * @param {Awaited<ReturnType<typeof queuePlaces>>} places - The merge queues
 * @returns {Pick<Standing, 'state' | 'reason' | 'workId'>} How far it is
 */
const progressOf = (runs, works, places) => {
  const job = mainOf(runs);
  const workId = job ? String(job.id) : null;
  const live = runs.filter(run => BUSY.has(String(run.state)));

  if (live.length > 0) {
    return { state: atWork(live), reason: null, workId };
  }

  if (!job) {
    return { state: 'needs-you', reason: 'Its job was deleted.', workId };
  }

  const lane = places.get(job.project_id) ?? null;
  const at = standingOf(job, lane);

  if (at.state === 'in-progress') {
    return { state: at.landing ? 'landing' : 'review', reason: null, workId };
  }

  /**
   * @param {Row} run - A job
   * @returns {boolean} Whether its work landed
   */
  const hasLanded = run =>
    works.get(String(run.id))?.state === 'landed' ||
    standingOf(run, places.get(run.project_id) ?? null).landed === true;

  if (!hasLanded(job)) {
    const reason = waitsBecause(job, at, works.get(String(job.id)));

    return { state: 'needs-you', reason, workId };
  }

  return runs.filter(wroteCommits).every(hasLanded)
    ? { state: 'done', reason: null, workId }
    : {
        state: 'needs-you',
        reason: 'What a sub-job wrote has not landed.',
        workId,
      };
};

/**
 * @param {Placed} task - The task
 * @param {Row[]} runs - Its jobs
 * @returns {Pick<Standing, 'state' | 'reason' | 'workId'> | null} How far a
 * task is whose jobs say nothing: null when they do, never for a closed one
 */
export const settled = (task, runs) => {
  const workId = mainOf(runs)?.id;
  const id = workId ? String(workId) : task.jobId;

  if (task.stage === 'done') {
    return { state: 'done', reason: null, workId: id };
  }

  if (task.stage === 'dropped') {
    return { state: 'left-out', reason: null, workId: id };
  }

  return task.jobId || runs.length > 0
    ? null
    : { state: 'todo', reason: null, workId: null };
};

/**
 * How far each task is, worked out from its jobs.
 *
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {Placed[]} tasks - The tasks
 * @returns {Promise<Map<string, Standing>>} The standing by task
 */
export const standings = async (deps, tasks) => {
  const runs = await runsOf(deps, tasks);
  const open = tasks.filter(task => task.stage === 'open');
  const jobs = open
    .flatMap(task => runs.get(task.id) ?? [])
    .filter(job => standsForItself(job) || wroteCommits(job));
  const works = await workStates(
    deps,
    jobs.map(job => String(job.id))
  );
  const places = await queuePlaces(deps, jobs);

  return new Map(
    tasks.map(task => {
      const own = runs.get(task.id) ?? [];
      const progress = settled(task, own) ?? progressOf(own, works, places);

      return [task.id, { ...progress, startable: startable(task, own) }];
    })
  );
};
