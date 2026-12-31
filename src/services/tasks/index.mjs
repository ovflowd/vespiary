/** Tasks people write down, and how far each one is. */

import { bindOperations } from '#core/operations.mjs';

import { findTask, openEnds, pageRows, toTask } from './rows.mjs';
import { standings } from './standing.mjs';
import { settle, start } from './start.mjs';
import { add, move, update } from './write.mjs';

/** @import { BoundOperations } from '../types.d.ts' */
/** @import { TaskDeps, TaskPage, TaskQuery, TaskView } from './types.d.ts' */

/**
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {ReturnType<typeof toTask>[]} tasks - Stored tasks
 * @returns {Promise<TaskView[]>} Each with how far it is
 */
const views = async (deps, tasks) => {
  const at = await standings(deps, tasks);
  const ends = await openEnds(deps);

  return tasks.map(({ writers: _writers, rank, ...task }) => {
    const end = task.stage === 'open' ? ends.get(task.projectId) : undefined;

    return {
      ...task,
      .../** @type {NonNullable<ReturnType<typeof at.get>>} */ (
        at.get(task.id)
      ),
      first: end?.first === rank,
      last: end?.last === rank,
    };
  });
};

/**
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {TaskQuery} query - Readable projects, filters and the page
 * @returns {Promise<TaskPage>} The open tasks in order, then the others
 */
const list = async (deps, query) => {
  const { rows, total, open } = await pageRows(deps, query);
  const tasks = await views(deps, rows.map(toTask));

  return { tasks, total, offset: Math.min(query.offset ?? 0, total), open };
};

/**
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {string} id - The task
 * @returns {Promise<TaskView>} It, with how far it is
 */
const view = async (deps, id) => {
  const task = await findTask(deps, id);
  const [shown] = await views(deps, [task]);

  return /** @type {TaskView} */ (shown);
};

/**
 * @param {TaskDeps} deps - The store and the services tasks use
 * @returns {BoundOperations<{ find: typeof findTask, view: typeof view,
 * list: typeof list, add: typeof add, update: typeof update, move: typeof
 * move, start: typeof start, settle: typeof settle }>} The service
 */
export const createTasksService = deps =>
  bindOperations(deps, {
    find: findTask,
    view,
    list,
    add,
    update,
    move,
    start,
    settle,
  });
