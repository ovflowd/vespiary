/** The boards somebody made, and the tasks of the one shown. */

import { api } from '../../lib/api.mjs';
import { readPage } from '../../lib/pagination.mjs';
import { location } from '../../lib/router.mjs';
import { usePagination } from '../../lib/use-pagination.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { COLUMN_STEP, SORTS, TASK_EVENTS } from './states.mjs';

/** @import { TaskFilters } from './use-tasks.mjs' */

/**
 * @param {boolean} wanted - Whether the written tasks are shown
 * @returns {{ data: any, error: Error | null, loading: boolean, reload: () => Promise<void> }}
 * The boards the viewer sees
 */
export const useBoards = wanted =>
  useResource(
    signal =>
      wanted ? api.get('/tasks/boards', { signal }) : Promise.resolve(null),
    [wanted],
    { events: ['changed.task', 'changed.project'] }
  );

/**
 * @param {any} board - A board
 * @returns {'board' | 'table'} How it is shown: as the address says, else as
 * it was made to open
 */
export const layoutOf = board => {
  const view = location.value.query.get('view');

  return view === 'board' || view === 'table' ? view : board.layout;
};

/**
 * @param {any} board - A board
 * @returns {{ sort: string, column: string }} The order and the one column the
 * address asks for, empty for all
 */
export const boardView = board => {
  const query = location.value.query;
  const sort = query.get('sort');
  const column = query.get('column');

  return {
    sort: SORTS.find(item => item.value === sort)?.value ?? SORTS[0].value,
    column:
      board.columns.find((/** @type {any} */ item) => item.id === column)?.id ??
      '',
  };
};

/**
 * @param {any} board - The board shown
 * @param {TaskFilters} filters - The project and the search
 * @returns {string} The query of its tasks
 */
const paramsOf = (board, { project, q }) => {
  const { sort, column } = boardView(board);
  const { size, offset } = readPage(location.value.query);
  const page = /** @type {Record<string, string>} */ (
    layoutOf(board) === 'board'
      ? { view: 'board', limit: String(COLUMN_STEP) }
      : {
          limit: String(size),
          offset: String(offset),
          ...(column && { column }),
        }
  );

  return new URLSearchParams({
    ...(project && { project }),
    ...(q && { q }),
    sort,
    ...page,
  }).toString();
};

/**
 * @param {any} board - The board shown, or null
 * @param {TaskFilters} filters - The project and the search
 * @returns {{ data: any, error: Error | null, loading: boolean, reload: () => Promise<void>, anchor: any, footer: any }}
 * Its tasks, their pager and where the pager scrolls to
 */
export const useBoardTasks = (board, filters) => {
  const params = board ? paramsOf(board, filters) : '';
  const resource = useResource(
    signal =>
      board
        ? api.get(`/tasks/boards/${board.id}/tasks?${params}`, { signal })
        : Promise.resolve(null),
    // A changed board may place its tasks in other columns.
    [board?.id, board?.revision, params],
    { events: TASK_EVENTS }
  );
  const paged = board && layoutOf(board) === 'table';
  const pages = usePagination(paged ? resource.data?.total : undefined);

  return { ...resource, anchor: pages.anchor, footer: pages.footer };
};
