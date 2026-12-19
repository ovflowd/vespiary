import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import {
  readMore,
  recoverPage,
  RecoveryError,
  REPLAY,
} from '../lib/paging.mjs';
import { Skeleton } from './skeleton.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Serializes requests from the observer and keyboard, cancelling on filter changes.
 * @param {string} key - Applied filters
 * @param {string|null} next - Cursor or end
 * @param {(cursor:string,signal:AbortSignal)=>Promise<number>} append - Returns how many rows were added
 * @returns The state for the footer and table
 */
export const usePaging = (key, next, append) => {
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
  }, [key]);

  /** Reads one page, keeping the cursor available after failure. */
  const load = async () => {
    if (!next || request.current) {
      return;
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
        append
      );
      if (!controller.signal.aborted) {
        setReload(false);
        setMessage(`Loaded ${count} more`);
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
  return { busy, failed, reload, message, next, load };
};

/**
 * Keeps older pages alongside a first page which may refresh independently.
 * @param {string} key - Applied filters
 * @param {{items:any[],next:string|null}|undefined} first - Current first page
 * @param {(cursor:string,signal:AbortSignal)=>Promise<{items:any[],next:string|null}>} read - Fetch another page
 * @returns Combined rows and paging state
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
    async (cursor, signal) => {
      const page = await readMore(
        cursor,
        signal,
        read,
        new Set(items.map(item => item.id))
      );
      if (!signal.aborted) {
        setExtra({
          items: [...(extra?.items ?? []), ...page.items],
          next: page.next,
        });
      }
      return page.items.length;
    }
  );
  return { items, paging };
};

/**
 * Re-observes after each page so short lists can fill a tall viewport.
 * @param {{automatic?:boolean,endLabel?:string,up?:boolean,paging:ReturnType<typeof usePaging>}} props - Current paging state
 * @returns {Markup} Status and keyboard fallback
 */
export const PagingFooter = ({
  up = false,
  automatic = true,
  endLabel = 'No older entries',
  paging: { busy, failed, reload, message, next, load },
}) => {
  const marker = useRef(/** @type {HTMLDivElement|null} */ (null));
  useLayoutEffect(() => {
    if (
      !automatic ||
      !next ||
      busy ||
      failed ||
      !marker.current ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return undefined;
    }
    let active = true;
    const observer = new IntersectionObserver(
      entries => {
        if (active && entries.some(entry => entry.isIntersecting)) {
          void load();
        }
      },
      { rootMargin: up ? '320px 0px 0px' : '0px 0px 320px' }
    );
    observer.observe(marker.current);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [automatic, next, busy, failed, load]);
  const fallback = next
    ? html`<button
        type="button"
        class=${!automatic || typeof IntersectionObserver === 'undefined' ? 'small' : 'small paging-button'}
        aria-disabled=${busy}
        onClick=${load}
      >
        Load older
      </button>`
    : html`<button
        type="button"
        class="muted small"
        aria-disabled="true"
        tabIndex="-1"
      >
        ${endLabel}
      </button>`;
  return html`<div ref=${marker} class="paging-footer">
    ${up && busy ? html`<${Skeleton} count=${1} />` : null}
    <span class="sr-only" aria-live="polite">${message}</span>
    ${failed ? html`<span role="alert">Could not load older entries.</span> <button type="button" class="small" onClick=${load}>${reload ? 'Reload list' : 'Retry'}</button>` : fallback}
  </div>`;
};

/**
 * Renders complete snapshots (including ranked queues) in batches.
 * @template T
 * @param {T[]} rows - Rows in display order
 * @param {string} [key] - Filter identity
 * @param {number} [size] - Batch size
 * @returns Visible rows and their continuation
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
    paging: rows.length > size ? paging : null,
  };
};

/**
 * Refreshes the loaded range on live changes, including decisions or
 * deletions below the first page. Appends only fetch the next cursor.
 * @param {string} key - Applied filters
 * @param {(before:string,signal:AbortSignal)=>Promise<{items:any[],next:string|null,total?:number,waiting?:number}>} read - Fetch one page
 * @param {string[]} events - Live changes
 * @returns Resource with all loaded items
 */
export const useCursorList = (key, read, events) => {
  const depth = useRef(1);
  const [extra, setExtra] = useState(
    /** @type {{base:unknown,items:any[],next:string|null}|null} */ (null)
  );
  useLayoutEffect(() => {
    depth.current = 1;
    setExtra(null);
  }, [key]);
  const resource = useResource(
    async signal => {
      const first = await read('', signal);
      const items = [...first.items];
      let next = first.next;
      for (let i = 1; i < depth.current && next && !signal.aborted; i++) {
        const page = await read(next, signal);
        items.push(...page.items);
        next = page.next;
      }
      return { ...first, items, next, key };
    },
    [key],
    { events }
  );
  const base = resource.data?.key === key ? resource.data : undefined;
  const current = extra && extra.base === base && base ? extra : base;
  const latest = useRef(base);
  latest.current = base;
  // Jobs can move between ranks while the next page is in flight.
  const items = [
    ...new Map((current?.items ?? []).map(item => [item.id, item])).values(),
  ];
  const paging = usePaging(
    key,
    current?.next ?? null,
    async (before, signal) => {
      const page = await readMore(
        before,
        signal,
        read,
        new Set(items.map(item => item.id))
      );
      if (!signal.aborted && latest.current === base) {
        depth.current++;
        setExtra({ base, items: [...items, ...page.items], next: page.next });
      }
      return page.items.length;
    }
  );
  return { ...resource, data: base, items, paging };
};

/**
 * Reads descending id pages from endpoints that return just an array.
 * @param {string} key - Filters
 * @param {(params:string,signal:AbortSignal)=>Promise<any>} get - Filtered endpoint
 * @param {string} field - Response collection
 * @param {string[]} events - Live changes
 * @returns Paged collection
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
 * @param {(cursor:string,signal:AbortSignal)=>Promise<{count:number,insert:()=>void}>} read - Fetch without changing layout
 * @returns Paging state for a top sentinel
 */
export const usePrepend = (box, key, cursor, read) => {
  const anchor = useRef(/** @type {number|null} */ (null));
  const paging = usePaging(key, cursor, async (before, signal) => {
    const page = await read(before, signal);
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
