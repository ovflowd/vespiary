import { html } from '../lib/html.mjs';
import { DataTable } from './ui/data-table.mjs';

/** @import { ComponentProps } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/**
 * A data table whose rows turn into cards where they have no room for
 * columns, so nothing scrolls sideways. A card starts with the row's `th` and
 * the cell with `row-state`, then has one line per cell with a `data-label`,
 * and ends with the actions. `row-extra` cells only show as a column, and
 * `wide-only` ones not where the columns are tight.
 *
 * @param {ComponentProps<typeof DataTable>} props - Those of
 * the table
 * @returns {Markup} The table
 */
export const RowCards = props =>
  html`<div class="row-cards"><${DataTable} ...${props} /></div>`;
