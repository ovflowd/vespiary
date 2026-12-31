import { api } from '../../lib/api.mjs';
import { readPage } from '../../lib/pagination.mjs';
import { location } from '../../lib/router.mjs';
import { usePagination } from '../../lib/use-pagination.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { TaskFilters } from './use-tasks.mjs' */

/**
 * The tasks somebody wrote down, read again when they or their jobs change.
 * With another tab open only their number is asked.
 *
 * @param {TaskFilters} filters - The tab and the filters
 * @returns {{ data: any, error: Error | null, loading: boolean, reload: () => Promise<void>, anchor: any, footer: any }}
 * The page of tasks, its pager and where the pager scrolls to
 */
export const usePlanned = ({ state, project, q }) => {
  const shown = state === 'planned';
  const { size, offset } = readPage(location.value.query);
  const params = new URLSearchParams({
    ...(project && { project }),
    ...(q && { q }),
    limit: String(shown ? size : 1),
    offset: String(shown ? offset : 0),
  }).toString();
  const resource = useResource(
    signal => api.get(`/tasks/planned?${params}`, { signal }),
    [params],
    {
      events: [
        'changed.task',
        'changed.project',
        'job.*',
        'queue.*',
        'merge.updated',
      ],
    }
  );
  const pages = usePagination(shown ? resource.data?.total : undefined);

  return { ...resource, anchor: pages.anchor, footer: pages.footer };
};
