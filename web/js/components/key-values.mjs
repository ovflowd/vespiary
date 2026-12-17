import { classes, html } from '../lib/html.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Facts as a list of terms and their values, the terms in a muted column.
 *
 * @param {{ small?: boolean, class?: string, children: Markup }} props
 * - `small` for the denser lists of cards, extra classes, and the Entry items
 * @returns {Markup} The description list
 */
export const KeyValues = ({ small, class: extra, children }) =>
  html`<dl class=${classes('kv', small && 'small', extra)}>${children}</dl>`;

/**
 * A term and its value in a KeyValues list.
 *
 * @param {{ term: Markup, children: Markup, class?: string }} props - The term,
 * its value and classes of the value
 * @returns {Markup} The pair
 */
export const Entry = ({ term, children, class: valueClass }) =>
  html`<dt>${term}</dt>
    <dd class=${valueClass}>${children}</dd>`;
