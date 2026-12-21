import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { BulkActionBar } from '../components/bulk-action-bar.mjs';
import { html } from './html.mjs';
import { toastError } from './toast.mjs';

/** @import { BulkAction, Removal } from '../components/bulk-action-bar.mjs' */

/** @param {string} name - Download name
 * @param {unknown[]} rows - Public fields of selected rows
 * @returns {BulkAction} Local download */
export function exportAction(name, rows) {
  return {
    label: 'Export',
    icon: 'download',
    /** Download a JSON summary. */
    run: () => {
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' })
      );
      const link = document.createElement('a');
      link.download = `${name}.json`;
      link.href = url;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  };
}

/** @template T
 * @typedef {{items:T[],key:string,snapshot?:object,next:string|null,total?:number,read:(cursor:string,signal:AbortSignal)=>Promise<{items:T[],next:string|null}>}} Pages */

/** @template T
 * @param {Pages<T>} pages - Current result and continuation
 * @param {(row:T)=>string} key - Row identity
 * @param {AbortSignal} signal - Cancel on navigation */
export async function collectRows(pages, key, signal) {
  const rows = new Map(pages.items.map(row => [key(row), row]));
  const seen = new Set();
  let cursor = pages.next;
  while (cursor !== null) {
    signal.throwIfAborted();
    if (seen.has(cursor)) {
      throw new Error('The list changed. Refresh and try again.');
    }
    seen.add(cursor);
    const page = await pages.read(cursor, signal);
    for (const row of page.items) {
      rows.set(key(row), row);
    }
    cursor = page.next;
  }
  signal.throwIfAborted();
  return [...rows.values()];
}

/** @template T
 * @param {T[]|Pages<T>} source - Visible records or a paged result
 * @param {(row:T)=>string} key - Row identity
 * @param {Set<string>} ids - Current selection */
function useRows(source, key, ids) {
  const pages = Array.isArray(source) ? null : source;
  // Cursor lists rebuild items on render and append, but replace the base
  // snapshot only on refresh. Offset lists supply the server array directly.
  const snapshot = pages?.snapshot ?? pages?.items;
  const [extra, cache] = useState(/** @type {T[]|null} */ (null));
  const pending = useRef(new AbortController());
  const filter = pages?.key;
  const previousFilter = useRef(filter);
  const [refreshing, setRefreshing] = useState(false);
  const items = Array.isArray(source) ? source : source.items;
  const rows = extra
    ? [...new Map([...extra, ...items].map(row => [key(row), row])).values()]
    : items;
  /** Fetch the complete snapshot for selection or reconciliation. */
  async function allRows() {
    if (!pages?.next) {
      return rows;
    }
    const result = await collectRows(pages, key, pending.current.signal);
    if (pages.total !== undefined && pages.total !== result.length) {
      throw new Error('The list changed. Refresh and try again.');
    }
    cache(result);
    return result;
  }
  useLayoutEffect(() => {
    const controller = new AbortController();
    pending.current = controller;
    cache(null);
    // A refresh can move selected rows past the visible page boundary.
    // Rebuild from fresh records so removed rows stay out of bulk actions.
    const reconcile =
      pages?.next &&
      previousFilter.current === filter &&
      ids.size > items.filter(row => ids.has(key(row))).length;
    previousFilter.current = filter;
    setRefreshing(Boolean(reconcile));
    /** Ignore cancelled reads when another snapshot arrives. */
    async function refresh() {
      try {
        await allRows();
      } catch (error) {
        if (!controller.signal.aborted) {
          toastError(error);
        }
      } finally {
        if (!controller.signal.aborted) {
          setRefreshing(false);
        }
      }
    }
    if (reconcile) {
      void refresh();
    }
    return () => controller.abort();
  }, [filter, pages?.total, snapshot]);
  return {
    refreshing,
    rows,
    allRows,
    total: pages?.total ?? rows.length,
    more: Boolean(pages?.next && !extra && pages.total === undefined),
    filter,
  };
}

/** @template T
 * @param {string} name - Collection
 * @param {T[]|Pages<T>} source - Filtered results
 * @param {(row:T)=>string} key - Stable key
 * @param {(row:T)=>string} label - Accessible row name */
export function useBulk(name, source, key, label) {
  const [ids, set] = useState(new Set(/** @type {string[]} */ ([])));
  const { rows, allRows, total, more, filter, refreshing } = useRows(
    source,
    key,
    ids
  );
  const [selecting, lock] = useState(false);
  const busy = selecting || refreshing;
  const selected = rows.filter(row => ids.has(key(row)));
  /** Clears the selection. */
  const clear = () => set(new Set());
  useLayoutEffect(clear, [filter]);
  /** Resolve the complete filtered set before checking its rows. */
  async function selectAll() {
    lock(true);
    try {
      const all = await allRows();
      set(new Set(all.map(key)));
    } catch (error) {
      if (/** @type {Error} */ (error).name !== 'AbortError') {
        toastError(error);
      }
    } finally {
      lock(false);
    }
  }
  /** @param {T} row - Visible entry */
  const check = row =>
    html`<input
      type="checkbox"
      aria-label=${`Select ${label(row)}`}
      disabled=${busy}
      checked=${ids.has(key(row))}
      onChange=${() => {
        const next = new Set(selected.map(key));
        if (!next.delete(key(row))) {
          next.add(key(row));
        }
        set(next);
      }}
    />`;
  /** @param {BulkAction[]} [actions] - Additional permitted commands
   * @param {Removal} [remove] - Optional deletion
   */
  const bar = (actions = [], remove) =>
    html`<${BulkActionBar}
      ...${{
        count: selected.length,
        total,
        busy,
        more,
        clear,
        selectAll,
        actions: [
          ...actions,
          exportAction(
            name,
            selected.map(row => ({ id: key(row), title: label(row) }))
          ),
        ],
        remove,
      }}
    />`;
  return { bar, check, selected, clear, selectAll, allRows };
}

/** Relate independently authorized edits without copying every id into each request.
 * @param {number} count - Requested operations */
export function batchOptions(count) {
  return { headers: { 'x-vespiary-batch': `${crypto.randomUUID()}/${count}` } };
}
