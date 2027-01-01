/** How tasks join a goal, and what they may wait for. */

import { conflict, forbidden, invalid } from '#core/errors.mjs';

import { GOAL_TASKS_MAX } from '../task-goal-constants.mjs';
import { findGoal, goalTasks } from './goal-rows.mjs';

/** @import { StoredGoal } from './goal-rows.mjs' */
/** @import { PlannedTask, TaskDeps, TaskWriter } from './types.d.ts' */

/**
 * @param {Pick<StoredGoal, 'stage'> | null} goal - A goal
 * @returns {boolean} Whether somebody pressed Start on it and it is not done
 */
export const isStarted = goal =>
  goal?.stage === 'open' || goal?.stage === 'paused';

/**
 * A done goal with work in it again waits for another Start.
 *
 * @param {TaskDeps} deps - The transaction
 * @param {StoredGoal} goal - A goal that gets an open task
 * @returns {Promise<void>}
 */
export const draftAgain = async ({ store, clock }, goal) => {
  if (goal.stage !== 'done') {
    return;
  }

  await store.run(
    `UPDATE task_goals SET stage = 'draft', reason = NULL, started_by = NULL,
       started_token = NULL, started_at = NULL, revision = revision + 1,
       updated_at = ? WHERE id = ?`,
    [clock.now(), goal.id]
  );
};

/**
 * @param {TaskDeps} deps - The transaction
 * @param {string} id - A goal
 * @param {{ title: string, taskId?: string }} task - The title, and the task
 * that has it
 * @returns {Promise<void>}
 * @throws `E_CONFLICT` when another task of the goal has the title
 */
export const assertTitleFree = async (deps, id, { title, taskId }) => {
  const others = await goalTasks(deps, id);
  const name = title.toLowerCase();
  const taken = others.some(
    task => task.id !== taskId && task.title.toLowerCase() === name
  );

  if (taken) {
    throw conflict(`This goal has a task with this title already: ${title}`);
  }
};

/**
 * Takes a task into a goal. What comes into a started goal starts without
 * another Start, so that takes the right to steer work.
 *
 * @param {TaskDeps} deps - The transaction, with the project locked
 * @param {{ id: string, projectId: string, title: string, taskId?: string }}
 * into - The goal and the task
 * @param {TaskWriter} writer - Who adds it
 * @returns {Promise<StoredGoal>} The goal as it was
 * @throws `E_FORBIDDEN`, `E_INVALID` or `E_CONFLICT`
 */
export const joinGoal = async (
  deps,
  { id, projectId, title, taskId },
  writer
) => {
  const goal = await findGoal(deps, id, { lock: true });

  if (goal.projectId !== projectId) {
    throw invalid('A goal takes tasks of its own project only');
  }

  if (isStarted(goal) && !writer.steer) {
    throw forbidden(
      'Only somebody who may steer work here can add to a started goal'
    );
  }

  if (goal.taskCount >= GOAL_TASKS_MAX) {
    throw conflict(
      `A goal can have ${GOAL_TASKS_MAX} tasks in all, also those left out or taken out since. Start another goal.`
    );
  }

  await assertTitleFree(deps, id, { title, taskId });
  await deps.store.run(
    'UPDATE task_goals SET task_count = task_count + 1, updated_at = ? WHERE id = ?',
    [deps.clock.now(), id]
  );
  await draftAgain(deps, goal);

  return goal;
};

/**
 * @param {Map<string, string[]>} needs - What each task of a goal waits for
 * @param {string} from - A task
 * @returns {boolean} Whether it waits for itself, over others
 */
const inCircle = (needs, from) => {
  const seen = new Set();
  const next = [...(needs.get(from) ?? [])];

  for (const id of next) {
    if (id === from) {
      return true;
    }

    if (!seen.has(id)) {
      seen.add(id);
      next.push(...(needs.get(id) ?? []));
    }
  }

  return false;
};

/**
 * @param {TaskDeps} deps - The transaction, with the project locked
 * @param {{ id: string | null, goalId: string | null, needs: string[], kept?: string[] }} task
 * - A task, null for one not stored yet, with what it is to wait for, and what
 * it waits for in this goal already, which may have left the goal since
 * @returns {Promise<string[]>} What it waits for, each once
 * @throws `E_INVALID`
 */
export const checkedNeeds = async (deps, { id, goalId, needs, kept = [] }) => {
  const wanted = [...new Set(needs)];

  if (wanted.length === 0) {
    return wanted;
  }

  if (!goalId) {
    throw invalid('Only a task of a goal can wait for others');
  }

  const tasks = await goalTasks(deps, goalId);
  const known = new Map(tasks.map(task => [task.id, task.needs]));

  /**
   * @param {string} other - A task to wait for
   * @returns {boolean} Whether this one cannot
   */
  const foreign = other =>
    other === id || (!known.has(other) && !kept.includes(other));

  if (wanted.some(foreign)) {
    throw invalid('A task waits for other tasks of its goal only');
  }

  if (id && inCircle(known.set(id, wanted), id)) {
    throw invalid('These tasks would wait for each other');
  }

  return wanted;
};

/**
 * Takes a task into the goal it is to be in, and checks what it waits for
 * there.
 *
 * @param {TaskDeps} deps - The transaction, with the project locked
 * @param {PlannedTask} task - The stored task
 * @param {{ patch: { title?: string, goal?: string | null, needs?: string[], stage?: PlannedTask['stage'] }, writer: TaskWriter }} change
 * - What changes, and who changes it
 * @returns {Promise<{ into: StoredGoal | null, needs?: string[] }>} The goal it
 * is in after, and what it waits for when that changes
 */
export const regroup = async (deps, task, { patch, writer }) => {
  const goalId = patch.goal === undefined ? task.goalId : patch.goal;
  const name = patch.title ?? task.title;
  const moves = goalId !== task.goalId;
  let into = null;

  if (goalId && moves) {
    into = await joinGoal(
      deps,
      { id: goalId, projectId: task.projectId, title: name, taskId: task.id },
      writer
    );
  } else if (goalId) {
    into = await findGoal(deps, goalId);

    if (name !== task.title) {
      await assertTitleFree(deps, goalId, { title: name, taskId: task.id });
    }

    if (patch.stage === 'open' && task.stage !== 'open') {
      await draftAgain(deps, into);
    }
  }

  // What it waited for belongs to the goal it leaves.
  const wanted = patch.needs ?? (moves ? [] : undefined);

  if (wanted === undefined) {
    return { into };
  }

  const after = await checkedNeeds(deps, {
    id: task.id,
    goalId,
    needs: wanted,
    kept: moves ? [] : task.needs,
  });

  return { into, needs: after };
};
