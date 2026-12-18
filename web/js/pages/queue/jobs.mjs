import { useCursorList } from '../../components/paging.mjs';
import { api } from '../../lib/api.mjs';
import { jobsParams } from './query.mjs';

/** @import { QueueQuery } from './query.mjs' */

/**
 * Pages the queue in run order and history by descending job id.
 * @param {QueueQuery} query - View and filters
 * @returns Jobs and the selection key
 */
export const useJobs = query => {
  const { view, project, state, q } = query;
  const key = JSON.stringify([view, project, state, q]);
  const resource = useCursorList(
    key,
    async (cursor, signal) => {
      const params = jobsParams(query, cursor);
      const page = await (view === 'active'
        ? api.get(`/queue?${params}`, { signal })
        : api.get(`/jobs?${params}`, { signal }));
      const more =
        view === 'history' && page.offset + page.jobs.length < page.total;
      return {
        items: page.jobs,
        total: page.total,
        waiting: page.waiting,
        next: page.next ?? (more ? page.jobs.at(-1)?.id : null),
      };
    },
    ['job.*', 'queue.*']
  );
  const jobs = {
    ...resource,
    data: resource.data && {
      jobs: resource.items,
      total: resource.data.total,
      waiting: resource.data.waiting,
    },
  };
  return { key, jobs };
};
