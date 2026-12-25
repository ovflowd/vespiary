import { html } from '../../lib/html.mjs';
import { Tooltip } from '../tooltip.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A key figure, optionally linking to where it comes from.
 *
 * @param {{ label: string, value: Markup, href?: string, hint?: string, detail?: string }} props
 * - Label, figure, link and a small note
 * @returns {Markup} The stat tile
 */
export const Stat = ({ label, value, href, hint, detail }) => {
  const body = html`<span class="label">${label}</span
    ><span class="value">${value}</span>
    ${hint ? html`<span class="muted small">${hint}</span>` : null}`;

  return href
    ? html`<${Tooltip} content=${detail}
        ><a class="stat" href=${href}>${body}</a><//
      >`
    : html`<div class="stat">${body}</div>`;
};
