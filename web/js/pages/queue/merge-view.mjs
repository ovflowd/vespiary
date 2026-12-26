import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { retiringActions } from '../../lib/merge-reasons.mjs';
import { readPage } from '../../lib/pagination.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Resource } from '../../types.d.ts' */

export const LANE_TABS = ['Active', 'Waiting', 'Landing', 'Failed', 'History'];

/**
 * @param {string|null|undefined} name - Entry category, or a tab in an older link
 * @returns {string | undefined} The canonical tab name, or undefined for an
 * unrecognized name
 */
const tabOf = name =>
  /^retired$/i.test(name ?? '')
    ? 'History'
    : LANE_TABS.find(tab => tab.toLowerCase() === name?.toLowerCase());

/** One queue uses the plain query keys. Several need keys of their own.
 * @param {any} lane - Queue
 * @param {number} count - Queues on the page
 * @returns {string} Query key prefix */
export const lanePrefix = (lane, count) =>
  count > 1 ? `${lane.project}-${lane.base}-` : '';

/** The chosen tab, or the one that holds a linked entry.
 * @param {URLSearchParams} query - Current URL
 * @param {any} lane - Queue
 * @param {string} prefix - Query key prefix
 * @returns {{tab:string,target:string|null}} Tab and linked entry */
export const laneView = (query, lane, prefix) => {
  const linked =
    query.get('base') === lane.base &&
    lane.entries.find((/** @type {any} */ e) => e.id === query.get('entry'));
  const asked = query.get(`${prefix}state`);
  return {
    tab: tabOf(asked) ?? tabOf(linked ? linked.category : null) ?? 'Active',
    target: linked ? linked.id : null,
  };
};

/** Another tab starts on its first page and drops the linked entry, which
 * would otherwise pull the lane back to its own tab.
 * @param {string} tab - Chosen tab
 * @param {string} prefix - Query key prefix
 * @param {string|null} target - Linked entry of this lane
 * @returns {Record<string,string|null>} What `setQuery` sets */
export const tabChange = (tab, prefix, target) => ({
  [`${prefix}state`]: tab === 'Active' ? null : tab.toLowerCase(),
  [`${prefix}page`]: null,
  ...(target && { entry: null, base: null }),
});

/** Opens the page of a linked entry unless the URL already names one.
 * @param {any[]} rows - Every row of the tab
 * @param {{target:string|null,prefix:string,loading:boolean}} options - Linked entry and paging state */
export const useLinkedPage = (rows, { target, prefix, loading }) => {
  const index = target ? rows.findIndex(e => e.id === target) : -1;
  useLayoutEffect(() => {
    const { query } = location.value;
    const { size } = readPage(query, prefix);
    if (!loading && index >= size && !query.has(`${prefix}page`)) {
      setQuery({ [`${prefix}page`]: String(Math.floor(index / size) + 1) });
    }
  }, [target, loading]);
};

/** Entries do not store who removed them or when, but the audit log does.
 * @param {any[]} entries - Retired entries
 * @returns {Resource<any[]>} Matching audit entries */
export const useRetirementAudit = entries => {
  const audit = useResource(async signal => {
    const pages = await Promise.all(
      Object.values(retiringActions).map(action =>
        api.get(`/audit?action=${action}&limit=1000`, { signal })
      )
    );
    return pages.flatMap(page => page.entries);
  }, []);
  const key = entries.map(e => `${e.id} ${e.state}`).join();
  const seen = useRef(key);
  useEffect(() => {
    if (seen.current !== key) {
      seen.current = key;
      void audit.reload();
    }
  }, [key]);
  return audit;
};
