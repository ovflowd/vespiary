import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import {
  PageBudget,
  readMore,
  recoverPage,
  RecoveryError,
  REPLAY,
} from '../lib/paging.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { SkeletonCard, SkeletonRow } from './skeleton.mjs';

/** @import { RefObject } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/**
 * Whether a list ever had a second page: only then does it need to say where
 * it ends.
 * @param {string | object} key - Applied filters or authoritative snapshot
 * @param {string|null} next - Cursor or end
 * @returns {boolean} True from the first continuation on
 */
const usePaged = (key, next) => {
  const paged = useMemo(() => ({ current: false }), [key]);
  paged.current ||= Boolean(next);
  return paged.current;
};

/**
 * Serializes requests from the observer and keyboard, cancelling on filter changes.
 * @param {string | object} key - Applied filters or authoritative snapshot
 * @param {string|null} next - Cursor or end
 * @param {(cursor:string,signal:AbortSignal,budget:PageBudget)=>Promise<number>} append - Returns how many rows were added
 * @param {PageBudget} [initial] - Budget used to seed this list
 * @returns {{
 * busy: boolean, failed: boolean, reload: boolean, message: string,
 * next: string | null, load: (manual?: boolean) => Promise<void>,
 * paused: boolean, empty: number, paged: boolean
 * }} The state for the footer and table
 */
export const usePaging = (key, next, append, initial) => {
  const operation = useMemo(
    () => ({ current: initial ?? new PageBudget(1) }),
    [key, initial]
  );
  const request = useRef(/** @type {AbortController|null} */ (null));
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(false);
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState('');
  useLayoutEffect(() => {
    setBusy(false);
    setReload(false);
    setFailed(false);
    setMessage('');
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [key, initial]);

  /** @param {boolean} [manual] - User action starts a fresh search */
  const load = async (manual = false) => {
    if (!next || request.current || (!manual && operation.current.full)) {
      return;
    }
    if (manual) {
      operation.current = new PageBudget();
    }
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFailed(false);
    setMessage('');
    try {
      const count = await recoverPage(
        reload ? REPLAY : next,
        controller.signal,
        append,
        operation.current
      );
      if (!controller.signal.aborted) {
        setReload(false);
        setMessage(count ? `Loaded ${count} more` : '');
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setReload(error instanceof RecoveryError);
        setFailed(true);
      }
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  };
  const { full, empty } = operation.current;
  const paused = Boolean(next && full && !busy && !failed);
  const state = { busy, failed, reload, message };
  return { ...state, next, load, paused, empty, paged: usePaged(key, next) };
};

/**
 * Keeps older pages alongside a first page which may refresh independently.
 * @param {string | object} key - Applied filters or authoritative snapshot
 * @param {{items:any[],next:string|null}|undefined} first - Current first page
 * @param {(cursor:string,signal:AbortSignal)=>Promise<{items:any[],next:string|null}>} read - Fetch another page
 * @returns {{
 * items: Awaited<ReturnType<PageReader>>['items'],
 * paging: ReturnType<typeof usePaging> & {count: number}, hasOlder: boolean
 * }} Combined rows and paging state
 */
export const useOlderPages = (key, first, read) => {
  const [extra, setExtra] = useState(
    /** @type {{items:any[],next:string|null}|null} */ (null)
  );
  useLayoutEffect(() => setExtra(null), [key]);
  const head = first?.items ?? [];
  const seen = new Set(head.map(item => item.id));
  const items = [
    ...head,
    ...(extra?.items ?? []).filter(item => !seen.has(item.id)),
  ];
  const paging = usePaging(
    key,
    extra ? extra.next : (first?.next ?? null),
    async (cursor, signal, budget) => {
      const page = await readMore(cursor, signal, read, {
        seen: new Set(items.map(item => item.id)),
        budget,
      });
      if (!signal.aborted) {
        setExtra({
          items: [...(extra?.items ?? []), ...page.items],
          next: page.next,
        });
      }
      return page.items.length;
    }
  );
  return {
    items,
    paging: { ...paging, count: items.length },
    hasOlder: extra !== null,
  };
};

/**
 * Finds the scrollport that would clip a viewport observer's margin.
 * @param {HTMLElement} marker - Continuation
 * @returns {HTMLElement|null} Nearest scroll container or viewport
 */
const scrollRoot = marker => {
  for (let node = marker.parentElement; node; node = node.parentElement) {
    if (['auto', 'scroll'].includes(getComputedStyle(node).overflowY)) {
      return node;
    }
  }
  return null;
};

/** @typedef {ReturnType<typeof usePaging> & {count?:number}} Paging */

/**
 * @param {number} empty - Consecutive pages without new rows
 * @returns {string} Visible status at the automatic request limit
 */
const searchStatus = empty =>
  empty
    ? `Searched ${empty} pages without finding more entries`
    : 'More entries may be available';

/**
 * Prefetch near the edge of the nearest scroll container.
 * @param {Paging} paging - Current page and request state
 * @param {boolean} automatic - Whether scrolling may request another page
 * @param {boolean} up - Watch the top edge for prepended history
 * @returns {RefObject<HTMLDivElement | null>} The footer marker
 */
const usePrefetch = ({ next, busy, failed, paused, load }, automatic, up) => {
  const marker = useRef(/** @type {HTMLDivElement|null} */ (null));
  useLayoutEffect(() => {
    if (
      paused ||
      !automatic ||
      !next ||
      busy ||
      failed ||
      !marker.current ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return undefined;
    }
    const root = scrollRoot(marker.current);
    const margin = Math.max(
      600,
      Math.ceil((root?.clientHeight || window.innerHeight) * 1.5)
    );
    let active = true;
    const observer = new IntersectionObserver(
      entries => {
        if (active && entries.some(entry => entry.isIntersecting)) {
          void load();
        }
      },
      { root, rootMargin: up ? `${margin}px 0px 0px` : `0px 0px ${margin}px` }
    );
    observer.observe(marker.current);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [automatic, next, busy, failed, paused, load, up]);
  return marker;
};

/**
 * @param {{grid?:string}} props - Match the layout above the sentinel
 * @returns {Markup} Markup for the skeleton card.
 */
const MoreRows = ({ grid }) =>
  grid
    ? html`<${SkeletonCard} grid=${grid} label="" />`
    : html`<${SkeletonRow} label="" />`;

/**
 * @param {number|undefined} count - Visible records for lists with a known count
 * @returns {Markup} Markup for the page count, or no content when hidden.
 */
const loadedCount = count =>
  count ? html`<span class="page-count">${count} loaded</span>` : null;

/**
 * @param {{paging:Paging,automatic:boolean,endLabel:string,moreLabel:string}} props - Loads more, or says that nothing is left
 * @returns {Markup} Markup for the paging end.
 */
const Continue = ({ paging, automatic, endLabel, moreLabel }) => {
  const { busy, next, load, paused } = paging;
  if (!next) {
    return html`<button
      type="button"
      class="paging-end muted small"
      aria-disabled="true"
      tabIndex="-1"
    >
      ${endLabel}
    </button>`;
  }
  const shown =
    paused || !automatic || typeof IntersectionObserver === 'undefined';
  return html`<button
    type="button"
    class=${shown ? 'small' : 'small paging-button'}
    aria-disabled=${busy}
    onClick=${() => load(true)}
  >
    ${paused ? 'Keep searching' : moreLabel}
  </button>`;
};

/**
 * Re-observes after each page so short lists can fill a tall viewport.
 * @param {{automatic?:boolean,endLabel?:string,moreLabel?:string,up?:boolean,table?:boolean,grid?:string,paging:Paging}} props - Current paging state
 * @returns {Markup} Status and keyboard fallback
 */
export const PagingFooter = ({
  up = false,
  table,
  grid,
  automatic = true,
  endLabel = 'No older entries',
  moreLabel = 'Load older',
  paging,
}) => {
  const marker = usePrefetch(paging, automatic, up);
  const { failed, reload, message, next, load, paused, empty } = paging;
  if (!paging.paged && !failed) {
    return null;
  }

  return html`<div ref=${marker} class="paging-footer">
    ${next && !table && automatic ? html`<div class="paging-rows" aria-hidden="true"><${MoreRows} grid=${grid} /></div>` : null}
    ${loadedCount(paging.count)}
    <span class=${paused ? 'muted small' : 'sr-only'} aria-live="polite"
      >${paused ? searchStatus(empty) : message}</span
    >
    ${failed ? html`<span role="alert">Could not load older entries.</span> <button type="button" class="small" onClick=${() => load(true)}>${reload ? 'Reload list' : 'Retry'}</button>` : html`<${Continue} ...${{ paging, automatic, endLabel, moreLabel }} />`}
  </div>`;
};

/**
 * Renders complete snapshots (including ranked queues) in batches.
 * @template T
 * @param {T[]} rows - Rows in display order
 * @param {string} [key] - Filter identity
 * @param {number} [size] - Batch size
 * @returns {{items:T[],paging:Paging|null}} Visible rows and their continuation
 */
export const useWindowedList = (rows, key = '', size = 50) => {
  const [limit, setLimit] = useState(size);
  useLayoutEffect(() => setLimit(size), [key, size]);
  const paging = usePaging(
    key,
    rows.length > limit ? String(limit) : null,
    async () => {
      setLimit(limit + size);
      return Math.min(size, rows.length - limit);
    }
  );
  return {
    items: rows.slice(0, limit),
    paging:
      rows.length > size
        ? { ...paging, count: Math.min(limit, rows.length) }
        : null,
  };
};

/** @typedef {(before:string,signal:AbortSignal)=>Promise<{items:any[],next:string|null,total?:number,waiting?:number}>} PageReader */

/**
 * Refill the visible range without dropping rows beyond the request limit.
 * @param {PageReader} read - Filtered page request
 * @param {AbortSignal} signal - Lifetime of this refresh
 * @param {any[]} previous - Rows visible before this refresh
 * @returns {Promise<Awaited<ReturnType<PageReader>> & {
 * budget: PageBudget
 * }>} Refreshed list and remaining automatic request budget
 */
const refreshRange = async (read, signal, previous) => {
  const budget = new PageBudget(1);
  const first = await readMore('', signal, read, {
    seen: new Set(),
    budget,
  });
  const items = [...first.items];
  let next = first.next;
  while (items.length < previous.length && next && !budget.full) {
    await budget.take(signal);
    const page = await readMore(next, signal, read, {
      seen: new Set(items.map(item => item.id)),
      budget,
    });
    items.push(...page.items);
    next = page.next;
  }
  if (next && items.length < previous.length) {
    const seen = new Set(items.map(item => item.id));
    items.push(
      ...previous.slice(items.length).filter(item => !seen.has(item.id))
    );
  }
  return { ...first, items, next, budget };
};

/**
 * Refreshes the loaded range on live changes, including decisions or
 * deletions below the first page. Appends only fetch the next cursor.
 * @param {string} key - Applied filters
 * @param {PageReader} read - Fetch one page
 * @param {string[]} events - Live changes
 * @param {number} [intervalMs] - How often to check for changes without an event
 * @returns {{ data: { key: string; items: any[]; next: string | null; total?: number; waiting?: number; budget: PageBudget } | undefined; items: any[]; paging: { count: number; busy: boolean; failed: boolean; reload: boolean; message: string; next: string | null; load: (manual?: boolean) => Promise<void>; paused: boolean; empty: number; paged: boolean }; pages: { items: any[]; key: string; snapshot: { key: string; items: any[]; next: string | null; total?: number; waiting?: number; budget: PageBudget } | undefined; next: string | null; read: PageReader; total: number | undefined }; error: Error | null; loading: boolean; reload: () => Promise<void>; replace: (value: { key: string; items: any[]; next: string | null; total?: number; waiting?: number; budget: PageBudget }) => void }} The resource, base, items and paging.
 */
export const useCursorList = (key, read, events, intervalMs) => {
  const previous = useRef(/** @type {any[]} */ ([]));
  const [extra, setExtra] = useState(
    /** @type {{base:unknown,items:any[],next:string|null}|null} */ (null)
  );
  useLayoutEffect(() => {
    setExtra(null);
  }, [key]);
  const resource = useResource(
    async signal => {
      const page = await refreshRange(read, signal, previous.current);
      return { ...page, key };
    },
    [key],
    { events, intervalMs }
  );
  const base = resource.data?.key === key ? resource.data : undefined;
  const current = extra && extra.base === base && base ? extra : base;
  const latest = useRef(base);
  latest.current = base;
  // Jobs can move between ranks while the next page is in flight.
  const items = [
    ...new Map((current?.items ?? []).map(item => [item.id, item])).values(),
  ];
  previous.current = items;
  const paging = usePaging(
    key,
    current?.next ?? null,
    async (before, signal, budget) => {
      const page = await readMore(before, signal, read, {
        seen: new Set(items.map(item => item.id)),
        budget,
      });
      if (!signal.aborted && latest.current === base) {
        setExtra({ base, items: [...items, ...page.items], next: page.next });
      }
      return page.items.length;
    },
    base?.budget
  );
  return {
    ...resource,
    data: base,
    items,
    paging: { ...paging, count: items.length },
    pages: {
      items,
      key,
      snapshot: base,
      next: paging.next,
      read,
      total: base?.total,
    },
  };
};

/**
 * Reads descending id pages from endpoints that return just an array.
 * @param {string} key - Filters
 * @param {(params:string,signal:AbortSignal)=>Promise<any>} get - Filtered endpoint
 * @param {string} field - Response collection
 * @param {string[]} events - Live changes
 * @returns {ReturnType<typeof useCursorList>} Paged collection
 */
export const useIdList = (key, get, field, events) =>
  useCursorList(
    key,
    async (before, signal) => {
      const params = new URLSearchParams({ limit: '50' });
      if (before) {
        params.set('before', before);
      }
      const result = await get(String(params), signal);
      const items = result[field];
      return { items, next: items.length === 50 ? items.at(-1).id : null };
    },
    events
  );

/**
 * Keeps the same text under the reader when older content is prepended.
 * @param {{current:HTMLElement|null}} box - Scroll container
 * @param {string} key - Stream identity
 * @param {string|null} cursor - Previous page
 * @param {(cursor:string,signal:AbortSignal,budget:PageBudget)=>Promise<{count:number,insert:()=>void}>} read - Fetch without changing layout
 * @returns {ReturnType<typeof usePaging>} Paging state for a top sentinel
 */
export const usePrepend = (box, key, cursor, read) => {
  const anchor = useRef(/** @type {number|null} */ (null));
  const paging = usePaging(key, cursor, async (before, signal, budget) => {
    const page = await read(before, signal, budget);
    if (!signal.aborted && box.current) {
      anchor.current = box.current.scrollHeight - box.current.scrollTop;
      page.insert();
    }
    return page.count;
  });
  useLayoutEffect(() => {
    if (!paging.busy && anchor.current !== null && box.current) {
      box.current.scrollTop = box.current.scrollHeight - anchor.current;
      anchor.current = null;
    }
  });
  return paging;
};
