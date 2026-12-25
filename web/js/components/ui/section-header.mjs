import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The top of a tab or section: what it is for on the left, its actions on
 * the right. Without a description the actions still sit on the right.
 *
 * @param {{ description?: Markup, children?: Markup }} props - The
 * description and the actions
 * @returns {Markup} The header
 */
export const SectionHeader = ({ description, children }) =>
  html`<div class="section-header">
    ${description ? html`<p class="muted">${description}</p>` : null}
    ${children ? html`<div class="row control-row" data-size="medium">${children}</div>` : null}
  </div>`;
