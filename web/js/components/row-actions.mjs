import { html } from '../lib/html.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Compact buttons side by side, right-aligned: the actions of a table row or
 * of one item.
 *
 * @param {{ children: Markup }} props - The buttons
 * @returns {Markup} The button row
 */
export const RowActions = ({ children }) =>
  html`<div class="row-actions">${children}</div>`;

/**
 * The last cell of a table row, holding its actions (see ACTIONS_COLUMN). The
 * cell shrinks to its buttons and never wraps them, so every row keeps one
 * height; the buttons sit in an inner box because a flex cell stops being a
 * table cell.
 *
 * @param {{ children: Markup, label?: string }} props - The buttons
 * @returns {Markup} The table cell
 */
export const ActionsCell = ({ children, label }) =>
  html`<td class="actions-cell" data-label=${label}>
    <div class="row-actions">${children}</div>
  </td>`;
