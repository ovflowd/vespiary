import { html } from './html.mjs';

/** @import { CheckboxProps } from './selection-types.d.ts' */

/**
 * Renders the native selection control used in compact rows and headers.
 * @param {CheckboxProps} props - Selection state, accessible name and handler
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
    onChange=${onChange}
  />`;

/**
 * Computes the state of a checkbox that selects a whole page.
 * @param {number} total - Number of eligible rows
 * @param {number} picked - Number of eligible rows selected
 */
export const pageCheckState = (total, picked) => ({
  checked: total > 0 && picked === total,
  indeterminate: picked > 0 && picked < total,
});
