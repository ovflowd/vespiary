import { CopyValue } from '../../components/buttons.mjs';
import { Badge } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

/** The tone of each check status. */
const TONES = /** @type {Record<string, Tone>} */ ({
  ok: 'ok',
  warn: 'warn',
  fail: 'danger',
  info: 'info',
  skip: 'neutral',
});

/**
 * The last test or check of an account or profile, its detail in the badge's
 * tooltip so a table cell stays one line.
 *
 * @param {{ check: any }} props - The stored check, or null
 * @returns {Markup} The status, with its detail on request
 */
export const CheckBadge = ({ check }) => {
  if (!check) {
    return html`<${Badge} tone="neutral">Not checked<//>`;
  }

  return html`<${Badge}
    tone=${TONES[check.status] ?? 'neutral'}
    detail=${check.detail}
    >${check.status}<//
  >`;
};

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
      Add this as ${what} on the host, then run the check. Commits show as
      verified only once the host lists the key and has verified the email.
    </p>
    <${CopyValue} value=${value} label="Copy public key" />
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

/**
 * Runs the host test for a git account.
 * @param {string} id - Record id
 * @returns {Promise<any>} The stored result
 */
export const runAccountTest = id =>
  api.post(`/git/accounts/${encodeURIComponent(id)}/test`);

/**
 * Runs the host check for a git profile.
 * @param {string} id - Record id
 * @returns {Promise<any>} The stored result
 */
export const runProfileCheck = id =>
  api.post(`/git/profiles/${encodeURIComponent(id)}/check`);
