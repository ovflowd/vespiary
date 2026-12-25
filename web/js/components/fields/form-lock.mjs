import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Locks the draft and its actions together while a save is pending.
 *
 * @param {{ busy: boolean, children: Markup }} props - Save state and controls
 * @returns {Markup} The form controls
 */
export const FormLock = ({ busy, children }) =>
  html`<fieldset
    class="form-lock"
    disabled=${busy}
    aria-busy=${busy || undefined}
  >
    ${children}
  </fieldset>`;
