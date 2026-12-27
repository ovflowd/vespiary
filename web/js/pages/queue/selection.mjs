import { useEffect, useRef, useState } from 'preact/hooks';

import { useSelectMode, toggled } from '../../lib/selection-checkbox.mjs';
import { toast } from '../../lib/toast.mjs';
import { matchingIds } from './jobs.mjs';

/** @import { QueueQuery } from './query.mjs' */

/**
 * @typedef {object} Selection
 * @property {boolean} active - Selection mode
 * @property {()=>void} enter - Begin selecting
 * @property {()=>void} clear - End selection
 * @property {Set<string>} ids - The picked jobs
 * @property {(id: string, on: boolean, order?:string[], shift?:boolean) => void} pick - Picks or drops one
 * @property {(ids: string[], on: boolean) => void} pickAll - Picks or drops
 * the jobs of a page
 */

/**
 * The picked jobs of the history, dropped whenever the filters
 * change.
 *
 * @param {unknown[]} deps - What starts a new selection
 * @returns {Selection} The selection
 */
export const useSelection = deps => {
  const [ids, setIds] = useState(() => new Set(/** @type {string[]} */ ([])));
  const { active, enter, clear, range } = useSelectMode(
    () => setIds(new Set()),
    deps
  );

  return {
    active,
    enter,
    clear,
    ids,
    /**
     * Picks or drops one job.
     *
     * @param {string} id - The job
     * @param {boolean} on - Pick it, else drop it
     * @param {string[]} [order] - Eligible rows on this page
     * @param {boolean} [shift] - Extend a range
     * @returns {void}
     */
    pick: (id, on, order = [], shift) =>
      setIds(current => toggled(current, range(order, id, shift), on)),
    /**
     * Picks or drops several jobs.
     *
     * @param {string[]} all - The jobs
     * @param {boolean} on - Pick them, else drop them
     * @returns {void}
     */
    pickAll: (all, on) => setIds(current => toggled(current, all, on)),
  };
};

/** @param {QueueQuery} query - Current filters
 * @param {Selection} selection - Jobs across all pages
 * @returns {{ busy: boolean; selectAll: () => Promise<void> }} The pending flag
 * and handler for selecting every matching job
 */
export const useMatching = (query, selection) => {
  const { view, state, q } = query;
  const pending = useRef(/** @type {AbortController|null} */ (null));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setBusy(false);
    return () => pending.current?.abort();
  }, [view, state, q, query.project, query.relation, selection.active]);
  /** Fetches the matching ids before updating the selection. */
  const selectAll = async () => {
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const ids = await matchingIds(query, controller.signal);
      if (!controller.signal.aborted) {
        selection.pickAll(ids, true);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        toast(/** @type {Error} */ (error).message, 'danger');
      }
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
      }
    }
  };
  return { busy, selectAll };
};
