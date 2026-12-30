import { createContext } from 'preact';
import { useContext } from 'preact/hooks';

import { api } from './api.mjs';
import { may, QUEUE_OPERATORS } from './rights.mjs';
import { useResource } from './use-resource.mjs';

/** @import { Resource } from '../types.d.ts' */

export const MergeContext = createContext(
  /** @type {Resource<any[]>} */ ({
    data: [],
    loading: false,
    error: null,
    /** No provider outside the signed-in dashboard. */
    reload: async () => {},
    /** Nothing to replace without a provider. */
    replace: () => {},
  })
);

/**
 * The one live snapshot the sidebar and the pages share.
 *
 * @returns {Resource<any[]>} The merge lanes
 */
export const useMergeQueue = () => useContext(MergeContext);

/**
 * What the lanes show: the queue, its policy, the titles and verdicts of its
 * work and their CI. Not `job.*`, whose progress would reload them all day.
 */
const MERGE_EVENTS = [
  'merge.updated',
  'job.updated',
  'job.succeeded',
  'ci.updated',
  'settings.changed',
  'changed.project',
];

/**
 * Loads the merge lanes of the projects the viewer steers, operates or
 * manages. Polls as well, for what only time changes.
 *
 * @returns {Resource<any[]>} The merge lanes
 */
export const useMergeResource = () => {
  const operates = may(QUEUE_OPERATORS);
  return useResource(
    signal =>
      operates ? api.get('/merge-queue', { signal }) : Promise.resolve([]),
    [operates],
    { events: MERGE_EVENTS, intervalMs: 60_000 }
  );
};
