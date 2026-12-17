import { classes, html } from '../lib/html.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Stat tiles in a grid that fits as many per row as the width allows.
 *
 * @param {{ class?: string, children: Markup }} props - Extra classes (a page's
 * own column count) and the Stat tiles
 * @returns {Markup} The grid
 */
export const StatGrid = ({ class: extra, children }) =>
  html`<div class=${classes('stats', extra)}>${children}</div>`;
