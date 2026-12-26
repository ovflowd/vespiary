import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { BulkActionBar } from '../components/bulk-action-bar.mjs';
import { downloadBlob } from './download.mjs';
import { html } from './html.mjs';
import { selectionCheckbox } from './selection-checkbox.mjs';
import { toastError } from './toast.mjs';

/** @import { Markup } from '../types.d.ts' */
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
      const blob = new Blob([JSON.stringify(rows, null, 2)], {
        type: 'application/json',
      });
      downloadBlob(blob, `${name}.json`);
    },
  };
}

/** @template T
 * @typedef {{items:T[],key:string,snapshot?:object,next:string|null,total?:number,read:(cursor:string,signal:AbortSignal)=>Promise<{items:T[],next:string|null}>}} Pages */

/** @template T
 * @param {Pages<T>} pages - Current result and continuation
 * @param {(row:T)=>string} key - Row identity
 * @param {AbortSignal} signal - Cancel on navigation
 * @returns {Promise<T[]>} Unique records accumulated across all fetched pages.
 */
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
 * @param {Set<string>} ids - Current selection
 * @returns {{ refreshing: boolean; rows: T[]; allRows: () => Promise<T[]>; total: number; more: boolean; filter: string | undefined }} The loaded records, paging metadata, and an action to collect every matching record.
 */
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
  /**
   * Fetch the complete snapshot for selection or reconciliation.
   * @returns {Promise<T[]>} All matching records, fetching additional pages when needed.
   */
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
 * @param {(row:T)=>string} label - Accessible row name
 * @returns {{ bar: (actions?: BulkAction[], remove?: Removal) => Markup; check: (row: T) => Markup; selected: T[]; clear: () => void; selectAll: () => Promise<void>; allRows: () => Promise<T[]> }} The selected records and controls for toggling, clearing, and expanding selection.
 */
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
  /**
   * Clears the selection.
   * @returns {void} No return value.
   */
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
  /**
   * @param {T} row - Visible entry
   * @returns {Markup} The selection checkbox for the visible row.
   */
  const check = row =>
    selectionCheckbox({
      label: `Select ${label(row)}`,
      disabled: busy,
      checked: ids.has(key(row)),
      /** Toggle this row in the bulk selection. */
      onChange: () => {
        const next = new Set(selected.map(key));
        if (!next.delete(key(row))) {
          next.add(key(row));
        }
        set(next);
      },
    });
  /** @param {BulkAction[]} [actions] - Additional permitted commands
   * @param {Removal} [remove] - Optional deletion
   * @returns {Markup} The toolbar for acting on selected records.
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
 * @param {number} count - Requested operations
 * @returns {{ headers: { 'x-vespiary-batch': string } }} Request options with a unique batch ID and the expected action count.
 */
export function batchOptions(count) {
  return { headers: { 'x-vespiary-batch': `${crypto.randomUUID()}/${count}` } };
}
