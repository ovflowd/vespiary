import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Progress inside a busy button.
 *
 * @returns {Markup} The spinner, hidden from assistive tech
 */
export const Spinner = () =>
  html`<span class="spinner" aria-hidden="true"></span>`;
