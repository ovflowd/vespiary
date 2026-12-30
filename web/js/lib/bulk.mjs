import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { BulkActionBar } from '../components/bulk-action-bar.mjs';
import { downloadBlob } from './download.mjs';
import { html } from './html.mjs';
import {
  pageCheckState,
  toggled,
  selectionCheckbox,
  useSelectMode,
} from './selection-checkbox.mjs';
import { toastError } from './toast.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { BulkAction } from '../components/bulk-action-bar.mjs' */
/** @import { Removal } from '../components/bulk-dialog.mjs' */

/** @param {string} name - Download name
 * @param {unknown[]} rows - Public fields of selected rows
 * @param {()=>void} clear - End selection after download
 * @returns {BulkAction} Local download */
export function exportAction(name, rows, clear) {
  return {
    label: 'Export',
    icon: 'download',
    /** Download a JSON summary. */
    run: () => {
      const blob = new Blob([JSON.stringify(rows, null, 2)], {
        type: 'application/json',
      });
      downloadBlob(blob, `${name}.json`);
      clear();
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
 * @returns {{ active:boolean, bar: (actions?: BulkAction[], remove?: Removal, includeExport?:boolean) => Markup; check: (row: T) => Markup; selected: T[]; total: number; more: boolean; clear: () => void; selectAll: () => Promise<void>; allRows: () => Promise<T[]> }} The selected records and controls for toggling, clearing, and expanding selection.
 */
export function useBulk(name, source, key, label) {
  const {
    active,
    enter,
    clear,
    selected,
    check,
    allRows,
    selectAll,
    busy,
    more,
    total,
    pageCheck,
  } = useChecks(source, key, label);
  /** @param {BulkAction[]} [actions] - Additional permitted commands
   * @param {Removal} [remove] - Optional deletion
   * @param {boolean} [includeExport] - Offer a local summary
   * @returns {Markup} The toolbar for acting on selected records.
   */
  const bar = (actions = [], remove, includeExport = true) =>
    (active || total > 0) &&
    html`<${BulkActionBar}
      ...${{
        enter: active ? undefined : enter,
        page: pageCheck,
        count: selected.length,
        total,
        busy,
        more,
        clear,
        selectAll,
        actions: [
          ...actions,
          ...(includeExport
            ? [
                exportAction(
                  name,
                  selected.map(row => ({ id: key(row), title: label(row) })),
                  clear
                ),
              ]
            : []),
        ],
        remove,
      }}
    />`;
  return {
    active,
    bar,
    check,
    selected,
    total,
    more,
    clear,
    selectAll,
    allRows,
  };
}

/** Relate independently authorized edits without copying every id into each request.
 * @param {number} count - Requested operations
 * @returns {{ headers: { 'x-vespiary-batch': string } }} Request options with a unique batch ID and the expected action count.
 */
export function batchOptions(count) {
  return { headers: { 'x-vespiary-batch': `${crypto.randomUUID()}/${count}` } };
}

/** @template T
 * @param {T[]|Pages<T>} source - Visible rows and continuation
 * @param {(row:T)=>string} key - Identity
 * @param {(row:T)=>string} label - Accessible name
 * @param {T[]} [visible] - Local page
 * @returns {{active:boolean,enter:()=>void,clear:()=>void,selected:T[],check:(row:T)=>Markup,allRows:()=>Promise<T[]>,selectAll:()=>Promise<void>,busy:boolean,more:boolean,total:number,pageCheck:Markup}} Current checks */
export function useChecks(source, key, label, visible) {
  const [ids, set] = useState(new Set(/** @type {string[]} */ ([])));
  const { rows, allRows, total, more, filter, refreshing } = useRows(
    source,
    key,
    ids
  );
  const [selecting, lock] = useState(false);
  const busy = selecting || refreshing;
  const selected = rows.filter(row => ids.has(key(row)));
  const session = useRef(0);
  const { active, clear, enter, range } = useSelectMode(() => {
    session.current += 1;
    set(new Set());
  }, [filter]);
  const page = (visible ?? (Array.isArray(source) ? source : source.items)).map(
    key
  );
  /** @param {string[]} changed - Current page or range
   * @param {boolean} on - Select or deselect */
  function toggle(changed, on) {
    set(toggled(new Set(selected.map(key)), changed, on));
  }
  /** @returns {Promise<void>} Load and select the complete result */
  const selectAll = () =>
    selectMatching(allRows, key, whileSelecting(session, set), lock);
  /**
   * @param {T} row - Visible entry
   * @returns {Markup} The selection checkbox for the visible row.
   */
  const check = row =>
    active &&
    selectionCheckbox({
      label: `Select ${label(row)}`,
      disabled: busy,
      checked: ids.has(key(row)),
      /** @param {MouseEvent & {currentTarget:HTMLInputElement}} event - Row click */
      onChange: event => {
        toggle(
          range(page, key(row), event.shiftKey),
          event.currentTarget.checked
        );
      },
    });
  const pageCheck = pageControl(page, ids, busy, toggle);
  return {
    active,
    enter,
    clear,
    selected,
    check,
    allRows,
    selectAll,
    busy,
    more,
    total,
    pageCheck,
  };
}

/** Drop an answer that arrives after its selection ended.
 * @template T
 * @param {{current:number}} session - Counts ended selections
 * @param {(value:T)=>void} set - Replace the selection
 * @returns {(value:T)=>void} Setter for the selection running now */
function whileSelecting(session, set) {
  const started = session.current;
  return value => {
    if (started === session.current) {
      set(value);
    }
  };
}

/** @param {string[]} page - Eligible keys
 * @param {Set<string>} ids - Selected keys
 * @param {boolean} busy - Loading
 * @param {(keys:string[],on:boolean)=>void} toggle - Apply checkbox
 * @returns {Markup} Visible page toggle */
function pageControl(page, ids, busy, toggle) {
  return html`<label class="check"
    >${selectionCheckbox({
      ...pageCheckState(page.length, page.filter(id => ids.has(id)).length),
      disabled: busy,
      /** @param {MouseEvent & {currentTarget:HTMLInputElement}} event - Page click */ onChange:
        event => {
          toggle(page, event.currentTarget.checked);
        },
    })}
    Select page</label
  >`;
}

/** Stop at the first failure so later rows stay untouched.
 * @template T
 * @param {T[]} rows - Confirmed snapshot
 * @param {(row:T)=>Promise<unknown>} apply - Individually authorized edit
 * @returns {Promise<void>} Resolves after all edits succeed */
export async function runBatch(rows, apply) {
  for (const [index, row] of rows.entries()) {
    try {
      await apply(row);
    } catch (error) {
      if (rows.length === 1) {
        throw error;
      }
      throw new Error(
        `Item ${index + 1} of ${rows.length} failed. ${index} completed. ${/** @type {Error} */ (error).message}`,
        { cause: error }
      );
    }
  }
}

/** @template T
 * @param {()=>Promise<T[]>} allRows - All matching records
 * @param {(row:T)=>string} key - Identity
 * @param {(ids:Set<string>)=>void} set - Replace selection
 * @param {(busy:boolean)=>void} lock - Prevent concurrent changes */
async function selectMatching(allRows, key, set, lock) {
  lock(true);
  try {
    const all = await allRows();
    set(new Set(all.map(key)));
  } catch (error) {
    if (/** @type {Error}  */ (error).name !== 'AbortError') {
      toastError(error);
    }
  } finally {
    lock(false);
  }
}
