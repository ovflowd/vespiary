/** The boards somebody made, and the tasks of the one shown. */

import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { COLUMN_STEP, TASK_EVENTS } from './states.mjs';
import { taskSort } from './use-planned.mjs';

/** @import { TaskFilters } from './use-tasks.mjs' */

/** @returns {ReturnType<typeof useResource<any>>} The visible boards */
export const useBoards = () =>
  useResource(signal => api.get('/tasks/boards', { signal }), [], {
    events: TASK_EVENTS,
  });

/**
 * @param {any} board - The board shown, or null
 * @param {TaskFilters} filters - The project and the search
 * @returns {{ data: any, error: Error | null, loading: boolean, reload: () => Promise<void> }}
 * First rows of each column
 */
export const useBoardTasks = (board, filters) => {
  const params = new URLSearchParams({
    ...(filters.project && { project: filters.project }),
    ...(filters.q && { q: filters.q }),
    view: 'board',
    sort: taskSort(),
    limit: String(COLUMN_STEP),
  }).toString();
  return useResource(
    signal =>
      board
        ? api.get(`/tasks/boards/${board.id}/tasks?${params}`, { signal })
        : Promise.resolve(null),
    // A changed board may place its tasks in other columns.
    [board?.id, board?.revision, params],
    { events: TASK_EVENTS }
  );
};
