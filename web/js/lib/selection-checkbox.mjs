import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { html } from './html.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { CheckboxProps } from './selection-types.d.ts' */

/**
 * Renders the native selection control used in compact rows and headers.
 * @param {CheckboxProps} props - Selection state, accessible name and handler
 * @returns {Markup} The row selection checkbox with its label and change handler.
 */
export const selectionCheckbox = ({
  label,
  checked,
  indeterminate,
  disabled,
  onChange,
}) =>
  html`<input
    type="checkbox"
    aria-label=${label}
    checked=${checked}
    indeterminate=${indeterminate}
    disabled=${disabled}
    onClick=${onChange}
  />`;

/**
 * Computes the state of a checkbox that selects a whole page.
 * @param {number} total - Number of eligible rows
 * @param {number} picked - Number of eligible rows selected
 * @returns {{ checked: boolean; indeterminate: boolean }} Whether the page checkbox is fully or partially selected.
 */
export const pageCheckState = (total, picked) => ({
  checked: total > 0 && picked === total,
  indeterminate: picked > 0 && picked < total,
});

/** @param {()=>void} reset - Drop selected records
 * @param {unknown[]} deps - Filters that invalidate selection
 * @returns {{active:boolean, enter:()=>void, clear:()=>void, range:(ids:string[], id:string, shift?:boolean)=>string[]}} List mode and range anchor
 */
export function useSelectMode(reset, deps) {
  const [active, show] = useState(false);
  const anchor = useRef('');
  /** Enter selection mode. */
  function enter() {
    show(true);
  }
  /** End this session, including its range anchor. */
  function clear() {
    reset();
    anchor.current = '';
    show(false);
  }
  useLayoutEffect(clear, deps);
  /** @param {string[]} ids - Eligible rows in display order
   * @param {string} id - Clicked row
   * @param {boolean} [shift] - Extend the range
   * @returns {string[]} Inclusive range on this page */
  function range(ids, id, shift) {
    const from = ids.indexOf(anchor.current);
    const to = ids.indexOf(id);
    if (shift && from >= 0 && to >= 0) {
      return ids.slice(Math.min(from, to), Math.max(from, to) + 1);
    }
    anchor.current = id;
    return [id];
  }
  return { active, enter, clear, range };
}

/**
 * A copy of a set with ids added or removed.
 *
 * @param {Set<string>} ids - The set
 * @param {string[]} changed - The ids to add or remove
 * @param {boolean} on - Add them, else remove them
 * @returns {Set<string>} The new set
 */
export const toggled = (ids, changed, on) => {
  const next = new Set(ids);
  for (const id of changed) {
    if (on) {
      next.add(id);
    } else {
      next.delete(id);
    }
  }

  return next;
};
