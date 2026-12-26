import { CopyValue } from '../../components/buttons/copy-value.mjs';
import { STATUS_LOOKS } from '../../components/checks-list.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { api } from '../../lib/api.mjs';
import { checkStatus } from '../../lib/checks.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The last test or check of an account or profile, its detail in the badge's
 * tooltip so a table cell stays one line.
 *
 * @param {{ check: any, connection?: boolean }} props - The stored check, or
 * null, and whether it signs in somewhere: a good one reads "Connected" then,
 * as on every other card
 * @returns {Markup} The status, with its detail on request
 */
export const CheckBadge = ({ check, connection }) => {
  if (!check) {
    return html`<${Badge} tone="neutral">Not tested<//>`;
  }

  const { tone, word } = STATUS_LOOKS[checkStatus(check.status)];
  return html`<${Badge} tone=${tone} detail=${check.detail}
    >${connection && tone === 'ok' ? 'Connected' : word}<//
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
      Add this as ${what} on the host, then run the test. Commits show as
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
