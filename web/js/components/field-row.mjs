import { html } from '../lib/html.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * A labelled field with its actions beside the control. Hints and errors stay
 * under the field and do not move the actions. A narrow container stacks them.
 *
 * @param {{children: Markup}} props - The field, then its actions
 * @returns {Markup} The aligned row
 */
export const FieldRow = ({ children }) =>
  html`<div class="field-group">
    <div class="field-row control-row">${children}</div>
  </div>`;
