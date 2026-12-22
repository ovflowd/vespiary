import { readPage, usePagination } from '../../components/pagination.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { location } from '../../lib/router.mjs';
import { jobsParams } from './query.mjs';

/** @import { QueueQuery } from './query.mjs' */

/** Jobs per request while every match is collected, few enough to be quick. */
const IDS_PER_REQUEST = 500;

/**
 * @param {URLSearchParams} params - Queue filters
 * @param {AbortSignal} signal - Cancellation signal
 */
export const activeJobs = async (params, signal) => {
  params.set('limit', '5000');
  params.set('view', 'summary');
  const first = await api.get(`/queue?${params}`, { signal });
  let next = first.next;
  while (next) {
    params.set('after', next);
    const more = await api.get(`/queue?${params}`, { signal });
    first.jobs.push(...more.jobs);
    next = more.next;
  }
  return first;
};

/**
 * @param {QueueQuery} query - Applied filters
 * @param {AbortSignal} signal - Cancellation signal
 */
export const matchingIds = async (query, signal) => {
  const ids = [];
  let before = '';
  do {
    const params = jobsParams(query, before);
    params.set('limit', String(IDS_PER_REQUEST));
    const { jobs, total } = await api.get(`/jobs?${params}`, { signal });
    ids.push(...jobs.map((/** @type {any} */ job) => job.id));
    if (!jobs.length || ids.length >= total) {
      break;
    }
    before = jobs.at(-1).id;
  } while (before);
  return ids;
};

/**
 * @param {QueueQuery} query - Applied filters
 */
export const useJobs = query => {
  const { view, project, state, q } = query;
  const key = JSON.stringify([view, project, state, q, query.relation]);
  const { size, offset } = readPage(location.value.query);
  const resource = useResource(
    signal => {
      const params = jobsParams(query);
      if (view === 'active') {
        return activeJobs(params, signal);
      }
      params.set('limit', String(size));
      params.set('offset', String(offset));
      return api.get(`/jobs?${params}`, { signal });
    },
    [key, size, offset],
    { events: ['ci.updated', 'job.*', 'queue.*', 'approval.decided'] }
  );
  const controls = usePagination(
    view === 'history' ? resource.data?.total : undefined
  );
  return { key, jobs: { ...resource, ...controls } };
};
