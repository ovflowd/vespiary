import { api } from '../../lib/api.mjs';
import { location } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { COLUMN_STEP, SORTS, TASK_EVENTS } from './states.mjs';

/** @import { TaskFilters } from './use-tasks.mjs' */

/** @returns {string} The order within each group */
export const taskSort = () => {
  const sort = location.value.query.get('sort');
  return SORTS.find(item => item.value === sort)?.value ?? SORTS[0].value;
};

/**
 * @param {TaskFilters} filters - The list filters
 * @param {boolean} elsewhere - Only the warning count is needed
 * @returns {ReturnType<typeof useResource<any>>} The first rows and totals of each group
 */
export const usePlanned = ({ project, q, goal }, elsewhere) => {
  const params = new URLSearchParams({
    ...(project && { project }),
    ...(!elsewhere && q && { q }),
    ...(!elsewhere && goal && { goal }),
    view: 'board',
    sort: taskSort(),
    limit: String(elsewhere ? 1 : COLUMN_STEP),
  }).toString();
  return useResource(
    signal => api.get(`/tasks/planned?${params}`, { signal }),
    [params],
    { events: TASK_EVENTS }
  );
};
