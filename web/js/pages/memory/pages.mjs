import { useLayoutEffect, useMemo, useRef } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { readPage } from '../../lib/pagination.mjs';
import { location } from '../../lib/router.mjs';
import { usePagination } from '../../lib/use-pagination.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Pages } from '../../lib/bulk.mjs' */
/** @import { memoryQuery } from '../../lib/memory-filters.mjs' */
/** @typedef {ReturnType<typeof memoryQuery>} Query */
/** @typedef {{items:any[],total:number}} Slice */

const preset = 10;

/** @param {Query} query - Applied filters
 * @param {number} offset - Start of the visible page
 * @param {Slice} slice - Cards as reviewed
 * @returns {Pages<any>['read']} Reader for all matches, starting at zero
 */
const readMatching =
  (query, offset, { items: visible, total }) =>
  async (cursor, signal) => {
    const start = Number(cursor);
    const limit = 100;
    const result = await api.post(
      '/memories',
      { ...query, offset: start, limit },
      { signal }
    );
    const { items } = /** @type {Slice} */ (result);
    const end = start + items.length;
    if (
      result.total !== total ||
      items.length !== Math.min(limit, total - start) ||
      items.some((item, index) => {
        const card = visible[start + index - offset];
        return card && (card.id !== item.id || card.revision !== item.revision);
      })
    ) {
      throw new Error('The list changed. Refresh and try again.');
    }
    return { items, next: end < total ? String(end) : null };
  };

/** @param {Slice} prior - Page under review
 * @param {Slice} latest - Live result
 * @returns {boolean} Whether the same cards remain in the same positions
 */
function sameCards(prior, latest) {
  return (
    prior.items.length === latest.items.length &&
    prior.items.every(
      (item, i) =>
        item.id === latest.items[i].id &&
        item.revision === latest.items[i].revision
    )
  );
}

/** Defer a redirect if a live change removed the page being read.
 * @param {number} offset - First result requested
 * @param {number|undefined} total - Original result count
 * @param {number|undefined} pending - Live count when cards moved
 * @returns {number|undefined} Total for the shared pager
 */
function pagerTotal(offset, total, pending) {
  return pending !== undefined && pending <= offset
    ? undefined
    : (pending ?? total);
}

/** @param {Query} query - Applied filters
 * @returns {{items:any[],pages?:Pages<any>,loading:boolean,error:Error|null,reload:()=>Promise<void>,pending?:number,anchor:any,footer:any}} Cards and navigation
 */
export function useMemoryPages(query) {
  const { size, offset } = readPage(location.value.query, '', preset);
  const request = { ...query, offset, limit: size };
  const key = JSON.stringify(request);
  const snapshot = useMemo(
    () => ({ version: 0, current: /** @type {Slice|undefined} */ (undefined) }),
    [key]
  );
  const resource = useResource(
    async signal => {
      const result = /** @type {Slice} */ (
        await api.post('/memories', request, { signal })
      );
      signal.throwIfAborted();
      const previous = snapshot.current;
      if (previous?.items.length && !sameCards(previous, result)) {
        return {
          key,
          slice: previous,
          pending: result.total,
          version: snapshot.version,
        };
      }
      snapshot.current = result;
      return { key, slice: result, version: snapshot.version };
    },
    [key],
    { events: ['changed.memory'], intervalMs: 60_000 }
  );
  const data = resource.data?.key === key ? resource.data : undefined;
  const slice = data?.slice;
  const { anchor, footer } = usePagination(
    pagerTotal(offset, slice?.total, data?.pending),
    '',
    'Memory pagination',
    preset
  );
  return {
    anchor,
    footer,
    loading: resource.loading || (!data && !resource.error),
    error: resource.error,
    pending: data?.pending,
    items: slice?.items ?? [],
    pages: slice && {
      ...slice,
      snapshot,
      key: JSON.stringify([key, data?.version]),
      next: slice.total > slice.items.length ? '0' : null,
      read: readMatching(query, offset, slice),
    },
    /** @returns {Promise<void>} Load a fresh page after a write or manual refresh */
    reload: () => {
      snapshot.version += 1;
      snapshot.current = undefined;
      return resource.reload();
    },
  };
}

/** @param {{status:string,count:number}[] | undefined} groups - Unfiltered, readable totals
 * @param {string} status - Selected status
 * @param {() => void} showActive - Apply the Active status
 */
export const useSuggestionStatus = (groups, status, showActive) => {
  const hasSuggestions = groups?.some(
    group => group.status === 'pending' && group.count > 0
  );
  const hadSuggestions = useRef(false);
  useLayoutEffect(() => {
    if (hasSuggestions === undefined) {
      return;
    }
    const emptied = hadSuggestions.current && !hasSuggestions;
    hadSuggestions.current = hasSuggestions;
    if (emptied && status === 'pending') {
      showActive();
    }
  }, [hasSuggestions, status]);
};
