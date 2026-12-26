import { createContext } from 'preact';
import { useContext } from 'preact/hooks';

import { api } from './api.mjs';
import { isAdmin } from './rights.mjs';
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
 * Loads the merge lanes, which only owners may read. Polls as well, to recover
 * missed events.
 *
 * @returns {Resource<any[]>} The merge lanes
 */
export const useMergeResource = () => {
  const admin = isAdmin();
  return useResource(
    signal =>
      admin ? api.get('/merge-queue', { signal }) : Promise.resolve([]),
    [admin],
    { events: ['merge.updated'], intervalMs: 10000 }
  );
};
