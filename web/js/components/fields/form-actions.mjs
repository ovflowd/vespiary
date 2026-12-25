import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The buttons that end a form or a dialog, right-aligned, the primary one
 * last.
 *
 * @param {{ children: Markup }} props - The buttons
 * @returns {Markup} The button row
 */
export const FormActions = ({ children }) =>
  html`<div class="actions control-row">${children}</div>`;
