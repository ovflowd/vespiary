/** The boards somebody made, and the tasks of the one shown. */

import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { readPreference, writePreference } from '../../lib/storage.mjs';
import { toastError } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { useBoardFilters } from './board-filters.mjs';
import { COLUMN_STEP, SORTS, TASK_EVENTS } from './states.mjs';
import { me } from './task-rights.mjs';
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
    sort: board?.sort ?? taskSort(),
    ...(board?.filters?.preview && { preview: board.filters.preview }),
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

/**
 * @param {any} saved - Stored board
 * @param {()=>Promise<void>} reload - Refresh after edits
 * @returns {any} Selected board with personal display settings
 */
export const useBoardView = (saved, reload) => {
  const filters = useBoardFilters(saved);
  const key = `vespiary.board.${me() ?? 'local'}.${saved?.id}`;
  const [local, setLocal] = useState(
    /** @type {{key:string,hidden:string[],sort:string}|null} */ (null)
  );
  if (!saved) {
    return null;
  }
  const current = local?.key === key ? local : null;
  const hidden =
    current?.hidden ??
    (readPreference(`${key}.hidden`) ?? '').split(',').filter(Boolean);
  const preferred = current?.sort ?? readPreference(`${key}.sort`);
  const sort =
    SORTS.find(item => item.value === preferred)?.value ?? taskSort();
  /** @param {string} value - Personal order */
  const setSort = value => {
    writePreference(`${key}.sort`, value);
    setLocal({ key, hidden, sort: value });
  };
  /** @param {string} field - Card or table field */
  const toggle = field => {
    const next = hidden.includes(field)
      ? hidden.filter(item => item !== field)
      : [...hidden, field];
    writePreference(`${key}.hidden`, next.join(','));
    setLocal({ key, hidden: next, sort });
  };
  /** @param {Record<string,unknown>} fields - Changed settings only */
  const patch = async fields => {
    await api.patch(`/tasks/boards/${saved.id}`, {
      revision: saved.revision,
      ...fields,
    });
    await reload();
  };
  /** @param {string} layout - Shared layout */
  const changeLayout = async layout => {
    try {
      await patch({ layout });
    } catch (error) {
      toastError(error);
    }
  };
  return {
    ...saved,
    filters,
    sort,
    hidden,
    toggle,
    setSort,
    patch,
    changeLayout,
  };
};
