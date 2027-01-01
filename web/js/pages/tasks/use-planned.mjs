import { api } from '../../lib/api.mjs';
import { readPage } from '../../lib/pagination.mjs';
import { location } from '../../lib/router.mjs';
import { readPreference, writePreference } from '../../lib/storage.mjs';
import { usePagination } from '../../lib/use-pagination.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { BOARD_LIMIT, SHOWN, SORTS, TASK_EVENTS } from './states.mjs';
import { me } from './task-rights.mjs';

/** @import { TaskFilters } from './use-tasks.mjs' */

/**
 * @param {string} name - A parameter of the address
 * @param {{ value: string }[]} known - What it may be, the first by default
 * @returns {string} Its value
 */
const chosen = (name, known) => {
  const value = location.value.query.get(name);

  return known.find(item => item.value === value)?.value ?? known[0].value;
};

/** @returns {string} Where this person's choice of view is kept */
const viewKey = () => `vespiary.tasks.view.${me() ?? 'browser'}`;

/**
 * @param {string} view - `table` or `board`, kept for the next visit
 * @returns {void}
 */
export const saveView = view => writePreference(viewKey(), view);

/**
 * How the written tasks are shown. The address says it, else what the person
 * last chose. An address that narrows the list means the table.
 *
 *
 * @returns {{ board: boolean, show: string, sort: string }} As a board or a
 * table, which of them the table has, and their order
 */
export const plannedView = () => {
  const { query } = location.value;
  const view =
    query.get('view') ??
    (query.has('show') ? 'table' : readPreference(viewKey()));
  const board = view === 'board';

  return {
    board,
    show: board ? 'open' : chosen('show', SHOWN),
    sort: chosen('sort', SORTS),
  };
};

/**
 * Whether the table shows the goals above it, and so only the tasks of no goal.
 * A search, another view or a filter shows all tasks in one list.
 *
 * @param {TaskFilters} filters - The tab and the filters
 * @returns {boolean} Whether it does
 */
export const groupsShown = ({ state, q, goal }) => {
  const { board, show } = plannedView();

  return state === 'planned' && !board && show === 'open' && !q && !goal;
};

/**
 * @param {TaskFilters} filters - The tab and the filters
 * @param {boolean} elsewhere - Whether a board somebody made shows instead
 * @returns {string} The query of GET /tasks/planned
 */
const paramsOf = (filters, elsewhere) => {
  const { state, project, q, goal } = filters;
  const { board, show, sort } = plannedView();
  const { size, offset } = readPage(location.value.query);
  const shown = state === 'planned' && !elsewhere;
  /** @type {Record<string, string>} */
  let page = { limit: '1' };

  if (shown && board) {
    page = { view: 'board', limit: String(BOARD_LIMIT), sort };
  } else if (shown) {
    page = { state: show, sort, limit: String(size), offset: String(offset) };
  }

  let only = '';

  if (shown) {
    only = groupsShown(filters) ? 'none' : goal;
  }

  return new URLSearchParams({
    ...(project && { project }),
    ...(only && { goal: only }),
    ...(q && { q }),
    ...page,
  }).toString();
};

/**
 * The tasks somebody wrote down, read again when they or their jobs change.
 * With another tab or a board of somebody's open only their number is asked.
 *
 * @param {TaskFilters} filters - The tab and the filters
 * @param {boolean} [elsewhere] - Whether a board somebody made shows instead
 * @returns {{ data: any, error: Error | null, loading: boolean, reload: () => Promise<void>, anchor: any, footer: any }}
 * The page of tasks, its pager and where the pager scrolls to
 */
export const usePlanned = (filters, elsewhere = false) => {
  const paged =
    filters.state === 'planned' && !elsewhere && !plannedView().board;
  const params = paramsOf(filters, elsewhere);
  const resource = useResource(
    signal => api.get(`/tasks/planned?${params}`, { signal }),
    [params],
    { events: TASK_EVENTS }
  );
  const pages = usePagination(paged ? resource.data?.total : undefined);

  return { ...resource, anchor: pages.anchor, footer: pages.footer };
};

/**
 * The done column's tasks, read only while it is unfolded.
 *
 * @param {TaskFilters} filters - The filters
 * @param {boolean} open - Whether the column is unfolded
 * @returns {{ data: any, error: Error | null, reload: () => Promise<void> }} The
 * latest done tasks, none while folded
 */
export const useDoneTasks = ({ project, q, goal }, open) => {
  const params = new URLSearchParams({
    ...(project && { project }),
    ...(goal && { goal }),
    ...(q && { q }),
    state: 'done',
    sort: plannedView().sort,
    limit: String(BOARD_LIMIT),
  }).toString();

  return useResource(
    signal =>
      open
        ? api.get(`/tasks/planned?${params}`, { signal })
        : Promise.resolve(null),
    [open, params],
    { events: TASK_EVENTS }
  );
};
