/**
 * Works through started goals: the next task of one starts once what it waits
 * for is done, which for work that writes means landed.
 */

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { sqlList } from '#store/sql.mjs';

import { getValue, setValue } from '../kv.mjs';
import { lockProject } from '../queue/rows.mjs';
import {
  GOAL_FAILURES_MAX,
  GOAL_STARTS_PER_DAY,
  TASK_TRIES,
} from '../task-goal-constants.mjs';
import { goalContext } from './goal-job.mjs';
import { goalTaskRows, toGoal } from './goal-rows.mjs';
import { starterOf } from './goal-starter.mjs';
import { landingRefusal } from './landing.mjs';
import { toTask } from './rows.mjs';
import { runsOf, standsForItself, startable } from './standing.mjs';
import { queueTask } from './start.mjs';
import { wordsDigest } from './vouch.mjs';
import { holdIssueWork } from './words.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor } from '../types.d.ts' */
/** @import { StoredGoal } from './goal-rows.mjs' */
/** @import { TaskDeps } from './types.d.ts' */
/** @typedef {ReturnType<typeof toTask> & { tries: number, vouched: string | null, issueSeen: string | null, workId: string | null, state: string, stateAt: number }} Task */

const STARTS = 'task.starts';
/** A job queued by hand goes first. */
const PRIORITY = -1;
/** What no later turn changes by itself, so the goal pauses and says it. */
const PAUSING = new Set([
  'E_CONFLICT',
  'E_FORBIDDEN',
  'E_INVALID',
  'E_NOT_FOUND',
]);

/** Errors for a start that lost to another change, which a later turn sees. */
const overtaken = new WeakSet();

/** @returns {Error} Such an error, which undoes the queued job */
const overtakenError = () => {
  const error = conflict('This goal changed meanwhile.');
  overtaken.add(error);

  return error;
};

/**
 * @param {Row} row - A stored task
 * @returns {Task} It, with what only the goals read
 */
const toGoalTask = row => ({
  ...toTask(row),
  tries: Number(row.tries),
  vouched: row.vouched === null ? null : String(row.vouched),
  issueSeen: row.issue_seen === null ? null : String(row.issue_seen),
  workId: row.work_id === null ? null : String(row.work_id),
  state: String(row.state),
  stateAt: Number(row.state_at),
});

/**
 * Marks a goal done, unless a task joined it or was opened again since the turn
 * read its tasks. Both happen with the project locked, and neither changes the
 * goal's revision.
 *
 * @param {TaskDeps} deps - The store
 * @param {StoredGoal} goal - A running goal with nothing left open
 * @returns {Promise<void>}
 */
const finish = async (deps, { id, projectId, revision }) =>
  deps.tx.run(async () => {
    await lockProject(deps, projectId);
    const { changes } = await deps.store.run(
      `UPDATE task_goals SET stage = 'done', reason = NULL, updated_at = ?
       WHERE id = ? AND stage = 'open' AND revision = ?
         AND EXISTS (SELECT 1 FROM tasks WHERE goal_id = task_goals.id)
         AND NOT EXISTS (SELECT 1 FROM tasks
           WHERE goal_id = task_goals.id AND stage = 'open')`,
      [deps.clock.now(), id, revision]
    );

    if (changes) {
      await deps.tx.changed('task');
    }
  });

/**
 * @param {TaskDeps} deps - The store
 * @param {StoredGoal} goal - A running goal
 * @param {{ stage: 'paused' | 'open', reason: string | null }} next
 * - Where it goes, and why
 * @returns {Promise<void>}
 */
const move = async (deps, goal, { stage, reason }) => {
  if (goal.stage === stage && goal.reason === reason) {
    return;
  }

  const { changes } = await deps.store.run(
    `UPDATE task_goals SET stage = ?, reason = ?, updated_at = ?
     WHERE id = ? AND stage = 'open' AND revision = ?`,
    [stage, reason, deps.clock.now(), goal.id, goal.revision]
  );

  if (changes) {
    await deps.tx.changed('task');
  }
};

/**
 * @param {Row[]} runs - The jobs of a task
 * @returns {Row | undefined} The newest one that stands for it
 */
const lastOf = runs => runs.findLast(standsForItself);

/**
 * Whether a task whose job failed gets its other try. Jobs others queued for it
 * since, such as a rerun, count too.
 *
 * @param {Task} task - A task
 * @param {Row[]} runs - Its jobs
 * @returns {boolean} True when Vespiary starts it once more
 */
const retries = (task, runs) =>
  task.tries < TASK_TRIES &&
  lastOf(runs)?.state === 'failed' &&
  runs.filter(standsForItself).length < TASK_TRIES &&
  startable(task, runs);

/**
 * A linked job is a job of the task too, also one Vespiary never started.
 *
 * @param {Task} task - A task
 * @param {Row[]} runs - Its jobs
 * @returns {boolean} Whether a job is to be queued for it
 */
const due = (task, runs) =>
  task.jobId || runs.some(standsForItself)
    ? retries(task, runs)
    : startable(task, runs);

/**
 * @param {Task} task - A task
 * @param {Map<string, Task>} tasks - The tasks of its goal
 * @param {Set<string>} done - Done tasks that left the goal
 * @returns {boolean} Whether all it waits for is done
 */
const ready = (task, tasks, done) =>
  task.needs.every(id =>
    tasks.has(id) ? tasks.get(id)?.stage === 'done' : done.has(id)
  );

/**
 * @param {TaskDeps} deps - The store
 * @param {string[]} ids - Tasks outside a goal that one of it waits for
 * @returns {Promise<Set<string>>} Those that are done
 */
const doneAmong = async ({ store }, ids) => {
  if (ids.length === 0) {
    return new Set();
  }

  const rows = await store.all(
    `SELECT id FROM tasks WHERE stage = 'done' AND id IN ${sqlList(ids)}`,
    ids
  );

  return new Set(rows.map(row => String(row.id)));
};

/**
 * Three tasks in a row whose jobs failed, since the goal was started last, mean
 * that something is wrong with more than one task.
 *
 * @param {StoredGoal} goal - A running goal
 * @param {Task[]} tasks - Its tasks
 * @param {Map<string, Row[]>} runs - The jobs of the open ones
 * @returns {boolean} Whether that is so
 */
const failing = (goal, tasks, runs) => {
  const outcomes = tasks
    .filter(task => task.tries > 0 && task.stateAt > (goal.startedAt ?? 0))
    .flatMap(task => {
      if (task.stage === 'done') {
        return [{ at: task.stateAt, failed: false }];
      }

      const own = runs.get(task.id) ?? [];
      const failed =
        task.stage === 'open' &&
        lastOf(own)?.state === 'failed' &&
        !retries(task, own);

      return failed ? [{ at: task.stateAt, failed }] : [];
    })
    .toSorted((a, b) => b.at - a.at)
    .slice(0, GOAL_FAILURES_MAX);

  return (
    outcomes.length === GOAL_FAILURES_MAX &&
    outcomes.every(outcome => outcome.failed)
  );
};

/**
 * @param {TaskDeps} deps - The store
 * @param {string} project - A project
 * @returns {Promise<boolean>} Whether a task of it still waits for a free place
 * in the job queue
 */
const waitsForPlace = async ({ store }, project) => {
  const row = await store.get(
    `SELECT id FROM jobs WHERE project_id = ? AND task_id IS NOT NULL
     AND state = 'queued' LIMIT 1`,
    [project]
  );

  return Boolean(row);
};

/**
 * @param {TaskDeps} deps - The store and clock
 * @param {string} project - A project
 * @returns {Promise<{ day: string, count: number }>} How many tasks Vespiary
 * started there today
 */
const startsToday = async (deps, project) => {
  const day = new Date(deps.clock.now()).toISOString().slice(0, 10);
  const value = await getValue(deps, STARTS, project);

  return { day, count: value?.day === day ? value.count : 0 };
};

/**
 * Checks again, in the transaction that queues the job, what let the task start,
 * and counts the start.
 *
 * @param {TaskDeps} deps - The transaction, with the project locked
 * @param {{ goal: StoredGoal, task: Task, jobId: string }} start - The goal, the
 * task and the job just queued for it
 * @returns {Promise<void>}
 */
const claimStart = async (deps, { goal, task, jobId }) => {
  const { changes } = await deps.store.run(
    `UPDATE task_goals SET reason = NULL WHERE id = ? AND stage = 'open'
     AND revision = ?`,
    [goal.id, goal.revision]
  );

  if (!changes) {
    throw overtakenError();
  }

  const done = await doneAmong(deps, task.needs);
  const { day, count } = await startsToday(deps, goal.projectId);

  if (done.size !== task.needs.length || count >= GOAL_STARTS_PER_DAY) {
    throw overtakenError();
  }

  // A linked job can be resumed without a change of its task.
  const runs = await runsOf(deps, [task]);
  const others = (runs.get(task.id) ?? []).filter(job => job.id !== jobId);

  if (!startable(task, others)) {
    throw overtakenError();
  }

  await setValue(deps, {
    namespace: STARTS,
    key: goal.projectId,
    value: { day, count: count + 1 },
  });
};

/**
 * Queues the job of one task of a goal.
 *
 * @param {TaskDeps} deps - The store and services
 * @param {{ goal: StoredGoal, task: Task, tasks: Task[] }} job - The goal, the
 * task to start, and all its tasks
 * @param {Actor} actor - Who it is queued as
 * @returns {Promise<void>}
 */
const startOne = async (deps, { goal, task, tasks }, actor) => {
  const { context, writers, issueWork } = await goalContext(deps, {
    goal,
    task,
    tasks,
  });

  // Nobody looks now, so only an issue link the starter saw may get their
  // right to comment on it and close it.
  const seen = task.issueSeen === task.issue?.url;

  await queueTask(deps, {
    task,
    actor: {
      ...actor,
      authorizeIssueDelivery: seen && actor.authorizeIssueDelivery,
    },
    writers,
    context,
    priority: PRIORITY,
    /**
     * @param {string} jobId - The job just queued
     * @returns {Promise<void>}
     */
    within: async jobId => {
      await claimStart(deps, { goal, task, jobId });

      if (issueWork) {
        await holdIssueWork(deps, [jobId]);
      }
    },
  });
};

/**
 * @param {TaskDeps} deps - The store and services
 * @param {{ goal: StoredGoal, task: Task, tasks: Task[] }} job - The next task
 * @returns {Promise<void>} Once it is queued, or its goal says why not
 */
const startNext = async (deps, { goal, task, tasks }) => {
  const project = await deps.projects.get(goal.projectId);
  const starter = await starterOf(deps, goal, project);
  if ('refusal' in starter) {
    await move(deps, goal, { stage: 'paused', reason: starter.refusal });

    return;
  }

  const refusal = await landingRefusal(deps, project);

  if (refusal) {
    await move(deps, goal, { stage: 'paused', reason: refusal });

    return;
  }

  const { count } = await startsToday(deps, goal.projectId);

  if (count >= GOAL_STARTS_PER_DAY) {
    await move(deps, goal, {
      stage: 'open',
      reason: `Vespiary started ${GOAL_STARTS_PER_DAY} tasks in this project today. The next ones start after midnight UTC.`,
    });

    return;
  }

  try {
    await startOne(deps, { goal, task, tasks }, starter.actor);
  } catch (error) {
    if (overtaken.has(/** @type {Error} */ (error))) {
      return;
    }

    if (!isVespiaryError(error) || !PAUSING.has(error.code)) {
      throw error;
    }

    // A task that changed under the start is read again on the next turn.
    const row = await deps.store.get(
      'SELECT revision FROM tasks WHERE id = ?',
      [task.id]
    );

    if (Number(row?.revision) !== task.revision) {
      return;
    }

    await move(deps, goal, {
      stage: 'paused',
      reason: `Vespiary could not start "${task.title}": ${error.message}`,
    });
  }
};

/**
 * Takes a running goal one step further: it is done, paused, or has its next
 * task started.
 *
 * @param {TaskDeps} deps - The store and services
 * @param {StoredGoal} goal - A running goal
 * @returns {Promise<void>}
 */
const advanceGoal = async (deps, goal) => {
  const rows = await goalTaskRows(deps, goal.id);
  const tasks = rows.map(toGoalTask);
  const open = tasks.filter(task => task.stage === 'open');

  if (tasks.length > 0 && open.length === 0) {
    await finish(deps, goal);

    return;
  }

  const runs = await runsOf(deps, open);

  if (failing(goal, tasks, runs)) {
    await move(deps, goal, {
      stage: 'paused',
      reason: `${GOAL_FAILURES_MAX} tasks in a row failed. Look at them before you resume.`,
    });

    return;
  }

  const byId = new Map(tasks.map(task => [task.id, task]));
  const outside = open.flatMap(task => task.needs).filter(id => !byId.has(id));
  const done = await doneAmong(deps, [...new Set(outside)]);
  const next = open.find(
    task =>
      !task.personId &&
      !task.fromIssue &&
      task.vouched === wordsDigest(task) &&
      ready(task, byId, done) &&
      due(task, runs.get(task.id) ?? [])
  );

  if (!next) {
    return;
  }

  const waiting = await waitsForPlace(deps, goal.projectId);

  if (!waiting) {
    await startNext(deps, { goal, task: next, tasks });
  }
};

/**
 * One turn over every running goal. It starts at most one task of a project
 * while another waits for a place, so more machines do more at once. Two turns
 * at the same time queue one job for a task, as the claim on it fails for the
 * second.
 *
 * @param {TaskDeps} deps - The store and services
 * @returns {Promise<void>}
 * @throws The first failure, once every goal had its turn
 */
export const advanceGoals = async deps => {
  const rows = await deps.store.all(
    `SELECT * FROM task_goals WHERE stage = 'open'
     ORDER BY project_id, started_at, id`
  );
  /** @type {unknown[]} */
  const failures = [];

  for (const goal of rows.map(toGoal)) {
    try {
      await advanceGoal(deps, goal);
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length > 0) {
    throw failures[0];
  }
};
