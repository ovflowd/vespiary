import { useEffect, useRef } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { readPage } from '../../lib/pagination.mjs';
import { location } from '../../lib/router.mjs';
import { usePagination } from '../../lib/use-pagination.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/**
 * @typedef {object} TaskFilters
 * @property {string} state - The tab shown, `all` for every state
 * @property {string} project - The project filter
 * @property {string} q - Text to look for
 * @property {string} goal - The goal the written tasks are narrowed to, or
 * `none`, or nothing
 */
/** @typedef {{ title: string | null, issueState: string | null }} Issue */
/**
 * @typedef {object} Known
 * @property {string} params - The query the page asked with
 * @property {Map<string, Issue | null>} issues - What the Git host said of each
 * issue, null for one it does not show
 */

/**
 * @param {any} task - A task
 * @returns {string} The key of the task.
 */
export const taskKey = ({ projectId, url }) => `${projectId} ${url}`;

/**
 * Notes what the Git host said about some issues. It is asked in order and for
 * two seconds at most, so the issues after the last answer are still to be
 * asked about.
 *
 * @param {Known['issues']} issues - What the page knows of its issues
 * @param {string[]} asked - The issues the request was about
 * @param {any} answer - The answer of GET /tasks
 */
const learn = (issues, asked, { tasks, total, offset }) => {
  const told = new Map(
    tasks.map((/** @type {any} */ task) => [taskKey(task), task])
  );
  const missing = asked.filter(key => !told.has(key));
  // An issue is also missing when its task just left the tab. The host refused
  // only those the answer has fewer rows for.
  const refused =
    missing.length === Math.min(asked.length, total - offset) - tasks.length;
  const last = asked.findLastIndex(key =>
    told.has(key) ? told.get(key).title !== null : refused
  );

  for (const key of last === -1 ? asked : asked.slice(0, last + 1)) {
    const task = told.get(key);

    // No answer now does not undo an earlier one.
    if (task && (task.title !== null || !issues.has(key))) {
      issues.set(key, { title: task.title, issueState: task.issueState });
    } else if (!task && refused) {
      issues.set(key, null);
    }
  }
};

/**
 * Reads a page of tasks. Events say nothing about the issues, so the Git host
 * is asked only about those it has not told the page about.
 *
 * @param {string} params - The query of GET /tasks
 * @param {{ current: Known }} known - What the page knows of its issues
 * @param {AbortSignal} signal - Ends the requests
 * @returns {Promise<any>} The answer of GET /tasks, how many issues the host
 * refused, and whether to go on asking it
 */
const readTasks = async (params, known, signal) => {
  if (known.current.params !== params) {
    known.current = { params, issues: new Map() };
  }

  const { issues } = known.current;
  const page = await api.get(`/tasks?${params}&titles=0`, { signal });
  /** @type {string[]} */
  const keys = page.tasks.map(taskKey);
  /**
   * @param {string} key - An issue
   * @returns {boolean} True if the task was not listed before.
   */
  const isNew = key => !issues.has(key);
  const first = keys.findIndex(isNew);
  const before = issues.size;

  if (first !== -1) {
    const asked = keys.slice(first, keys.findLastIndex(isNew) + 1);
    const query = new URLSearchParams(params);
    query.set('offset', String(page.offset + first));
    query.set('limit', String(asked.length));
    const answer = await api.get(`/tasks?${query}`, { signal });
    learn(issues, asked, answer);
  }

  const more = issues.size > before && keys.some(isNew);
  const tasks = page.tasks.flatMap((/** @type {any} */ task) => {
    const issue = issues.get(taskKey(task));

    return issue === null
      ? []
      : [{ ...task, ...issue, loading: more && !issue }];
  });

  return { ...page, tasks, refused: keys.length - tasks.length, more };
};

/**
 * The page of tasks the URL asks for, read again after events of jobs and
 * merge queues, and while a slow Git host still tells about its issues. On the
 * Planned tab only the counts of the other tabs are read.
 *
 * @param {TaskFilters} filters - The tab and the filters
 * @returns {{ data: any; error: Error | null; loading: boolean; reload: () => Promise<void>; replace: (value: any) => void; offset: number; size: number; anchor: any; footer: any; }} The page of tasks with its loading state.
 */
export const useTasks = ({ state, project, q }) => {
  const { size, offset } = readPage(location.value.query);
  const counting = state === 'planned';
  const params = new URLSearchParams({
    ...(state !== 'all' && !counting && { state }),
    ...(project && { project }),
    ...(q && { q }),
    limit: String(counting ? 1 : size),
    offset: String(counting ? 0 : offset),
  }).toString();
  const known = useRef(
    /** @type {Known} */ ({ params: '', issues: new Map() })
  );
  const resource = useResource(
    signal =>
      counting
        ? api.get(`/tasks?${params}&titles=0`, { signal })
        : readTasks(params, known, signal),
    [params, counting],
    { events: ['job.*', 'queue.*', 'merge.updated'] }
  );
  const { data, reload } = resource;

  useEffect(() => {
    if (data?.more) {
      void reload();
    }
  }, [data]);

  return { ...resource, ...usePagination(counting ? undefined : data?.total) };
};
