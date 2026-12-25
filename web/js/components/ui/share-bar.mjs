import { pct } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A part of a whole as a bar with its percentage beside it. Unlike `Meter` it
 * never turns high: a large share is not a warning.
 *
 * @param {{ label: string, value: number }} props - Accessible name of the
 * bar, and the share in percent
 * @returns {Markup} The bar and the percentage
 */
export const ShareBar = ({ label, value }) =>
  html`<div class="portion-bar">
    <progress max="100" value=${value} aria-label=${label}></progress>
    <span class="muted small">${pct(value)}</span>
  </div>`;
