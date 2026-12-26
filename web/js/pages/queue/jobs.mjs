import { api } from '../../lib/api.mjs';
import { readPage } from '../../lib/pagination.mjs';
import { location } from '../../lib/router.mjs';
import { usePagination } from '../../lib/use-pagination.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { jobsParams } from './query.mjs';

/** @import { Resource } from '../../types.d.ts' */
/**
 * @typedef {{id: string; title: string; state: string; projectId: string;
 * [field: string]: unknown}} QueueJob
 */

/** @import { QueueQuery } from './query.mjs' */

/** Jobs per request while every match is collected, few enough to be quick. */
const IDS_PER_REQUEST = 500;

/**
 * @param {URLSearchParams} params - Queue filters
 * @param {AbortSignal} signal - Cancellation signal
 * @returns {Promise<{jobs: QueueJob[]; next: string | null; total: number}>}
 * The first active-jobs response with all fetched items combined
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
 * @returns {Promise<string[]>} The IDs from all pages matching the queue
 * filters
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
 * @param {boolean} [merging] - The Merge queue tab is open, which shows no jobs
 * @returns {{
 * key: string;
 * jobs: Resource<{jobs: QueueJob[]; total: number
 * }> & ReturnType<typeof usePagination> & {replace: (value: {jobs: QueueJob[];
 * total: number} | undefined) => void}}} The current filter key and paginated
 * job resource
 */
export const useJobs = (query, merging = false) => {
  const { view, project, state, q } = query;
  const key = JSON.stringify([
    view,
    project,
    state,
    q,
    query.relation,
    merging,
  ]);
  const { size, offset } = readPage(location.value.query);
  const resource = useResource(
    signal => {
      if (merging) {
        return Promise.resolve(undefined);
      }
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
