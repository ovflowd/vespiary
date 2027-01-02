/** Why Vespiary does not start a task of a goal yet, besides what its jobs say. */

import { readInSteps, sqlList } from '#store/sql.mjs';

import { wordsDigest } from './vouch.mjs';

/** @import { toTask } from './rows.mjs' */
/** @import { TaskDeps, PlannedTask } from './types.d.ts' */
/** @typedef {Pick<PlannedTask, 'id' | 'title' | 'stage'>} Needed */

export const FROM_ISSUE =
  'It came from an issue, so a person reads it and presses Start.';

/** Tasks a sentence names before it counts the rest. */
const NAMED = 2;

/**
 * @param {TaskDeps} deps - The store
 * @param {ReturnType<typeof toTask>[]} tasks - The tasks of a goal
 * @returns {Promise<Map<string, Needed>>} Every task one of them waits for, also
 * one that has left the goal
 */
export const neededBy = async ({ store }, tasks) => {
  const ids = [...new Set(tasks.flatMap(task => task.needs))];

  const rows = await readInSteps(ids, part =>
    store.all(
      `SELECT id, title, stage FROM tasks WHERE id IN ${sqlList(part)}`,
      part
    )
  );

  return new Map(
    rows.map(row => [
      String(row.id),
      {
        id: String(row.id),
        title: String(row.title),
        stage: /** @type {Needed['stage']} */ (row.stage),
      },
    ])
  );
};

/**
 * @param {Pick<PlannedTask, 'needs'>} task - A task
 * @param {Map<string, Needed>} needed - The tasks waited for
 * @returns {Needed[]} Those it waits for that are not done
 */
export const unmet = ({ needs }, needed) =>
  needs
    .map(id => needed.get(id))
    .filter(other => other !== undefined && other.stage !== 'done')
    .map(other => /** @type {Needed} */ (other));

/**
 * @param {Needed[]} tasks - Tasks
 * @returns {string} Their titles in a sentence
 */
const named = tasks => {
  const shown = tasks
    .slice(0, NAMED)
    .map(task => `"${task.title}"`)
    .join(' and ');
  const rest = tasks.length - NAMED;

  return rest > 0 ? `${shown} and ${rest} more` : shown;
};

/**
 * @param {Needed[]} waiting - What a task waits for
 * @returns {string | null} So in one sentence, or null for nothing
 */
export const waitsFor = waiting => {
  const dropped = waiting.filter(task => task.stage === 'dropped');

  if (dropped.length > 0) {
    return `It waits for ${named(dropped)}, which was left out.`;
  }

  return waiting.length > 0 ? `Waits for ${named(waiting)}.` : null;
};

/**
 * @param {ReturnType<typeof toTask> & { vouched: string | null }} task - A task
 * of a goal
 * @param {{ started: boolean, needed: Map<string, Needed> }} goal - Whether
 * somebody pressed Start, and the tasks waited for
 * @returns {string | null} Why Vespiary leaves it, when its goal or its words
 * say so
 */
export const holdOf = (task, { started, needed }) => {
  if (task.stage !== 'open' || task.personId) {
    return null;
  }

  if (task.fromIssue) {
    return FROM_ISSUE;
  }

  if (started && !task.jobId && task.vouched !== wordsDigest(task)) {
    const why =
      task.vouched === null
        ? "This goal's Start did not show it."
        : 'Its words changed since this goal was started.';

    return `${why} Pause the goal and start it again.`;
  }

  return waitsFor(unmet(task, needed));
};
