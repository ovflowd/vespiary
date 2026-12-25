import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A group of related fields under a legend, `grid` laying them out in
 * columns.
 *
 * @param {{ legend: Markup, grid?: boolean, children: Markup }} props - The
 * group's name, whether its fields sit in a grid, and the fields
 * @returns {Markup} The fieldset
 */
export const Fieldset = ({ legend, grid, children }) =>
  html`<fieldset>
    <legend>${legend}</legend>
    ${grid ? html`<div class="form-grid">${children}</div>` : children}
  </fieldset>`;
