/** The goals of the Tasks page, and the tasks of the unfolded ones. */

import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { TASK_EVENTS } from './states.mjs';

/** The goals read at once, which is also the most one project can have. */
const GOALS_SHOWN = 100;

/**
 * @param {boolean} wanted - Whether the written tasks are shown
 * @param {string} project - The project filtered to, or nothing
 * @returns {{ data: any, error: Error | null, loading: boolean, reload: () => Promise<void> }}
 * The goals that are not done, with their numbers
 */
export const useGoals = (wanted, project) => {
  const params = new URLSearchParams({
    limit: String(GOALS_SHOWN),
    ...(project && { project }),
  }).toString();

  return useResource(
    signal =>
      wanted
        ? api.get(`/tasks/goals?${params}`, { signal })
        : Promise.resolve(null),
    [wanted, params],
    { events: TASK_EVENTS }
  );
};

/**
 * @param {boolean} wanted - Whether the done goals are unfolded
 * @param {string} project - The project filtered to, or nothing
 * @returns {{ data: any, error: Error | null, reload: () => Promise<void> }}
 * The goals that are done
 */
export const useFinishedGoals = (wanted, project) => {
  const params = new URLSearchParams({
    state: 'done',
    limit: String(GOALS_SHOWN),
    ...(project && { project }),
  }).toString();

  return useResource(
    signal =>
      wanted
        ? api.get(`/tasks/goals?${params}`, { signal })
        : Promise.resolve(null),
    [wanted, params],
    { events: TASK_EVENTS }
  );
};

/**
 * @param {string} id - A goal, or nothing
 * @returns {{ data: any, error: Error | null, reload: () => Promise<void> }} It
 * with its tasks
 */
export const useGoal = id =>
  useResource(
    signal =>
      id ? api.get(`/tasks/goals/${id}`, { signal }) : Promise.resolve(null),
    [id],
    { events: TASK_EVENTS }
  );
