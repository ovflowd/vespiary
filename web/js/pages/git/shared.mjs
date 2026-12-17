import { CopyButton } from '../../components/buttons.mjs';
import { Badge } from '../../components/ui.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** The tone of each check status. */
const TONES = /** @type {Record<string, string>} */ ({
  ok: 'ok',
  warn: 'warn',
  fail: 'danger',
  skip: 'neutral',
});

/**
 * The last test or check of an account or profile.
 *
 * @param {{ check: any }} props - The stored check, or null
 * @returns {Markup} The status and its detail
 */
export const CheckBadge = ({ check }) =>
  check
    ? html`<${Badge}
          tone=${TONES[check.status] ?? 'neutral'}
          title=${check.detail}
          >${check.status}<//
        >
        <div class="muted small">${check.detail}</div>`
    : html`<${Badge} tone="neutral">not checked<//>`;

/**
 * A public key to register on the host, with a copy button.
 *
 * @param {{ value: string, what: string }} props - The key and what to add
 * it as
 * @returns {Markup} The key
 */
export const PublicKey = ({ value, what }) =>
  html`<div class="stack">
    <p class="small">
      Add this as ${what} on the host, then run the check: commits only show as
      verified once the host lists the key and the email is verified there.
    </p>
    <pre class="mono small wrap">${value}</pre>
    <div class="row">
      <${CopyButton} text=${value} label="Copy public key" />
    </div>
  </div>`;

/**
 * The options of a select of accounts or profiles, with "default" first.
 *
 * @param {any[]} items - The accounts or profiles
 * @param {(item: any) => string} label - The text of one
 * @returns {{ value: string, label: string }[]} The options
 */
export const choices = (items, label) => [
  { value: '', label: 'Default for the host' },
  ...items.map(item => ({ value: item.id, label: label(item) })),
];
