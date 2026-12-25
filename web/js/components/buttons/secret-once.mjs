import { html } from '../../lib/html.mjs';
import { CopyValue } from './copy-value.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A value shown once (new API token, invite link): copy it now, it is not
 * retrievable later.
 *
 * @param {{ value: string, note?: string }} props - The value and the note
 * below it
 * @returns {Markup} The value with a copy button
 */
export const SecretOnce = ({
  value,
  note = 'Copy it now. It won’t be shown again.',
}) =>
  html`<div class="stack">
    <${CopyValue} value=${value} />
    <p class="muted small">${note}</p>
  </div>`;
