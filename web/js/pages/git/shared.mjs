import { CopyValue } from '../../components/buttons.mjs';
import { Badge } from '../../components/ui.mjs';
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
 * tooltip so a table cell stays one line, or under the badge in a list of
 * checks, where the detail is the point.
 *
 * @param {{ check: any, inline?: boolean }} props - The stored check, or
 * null, and `inline` to show the detail under the badge
 * @returns {Markup} The status and its detail
 */
export const CheckBadge = ({ check, inline }) => {
  if (!check) {
    return html`<${Badge} tone="neutral">not checked<//>`;
  }

  const tone = TONES[check.status] ?? 'neutral';

  return inline
    ? html`<${Badge} tone=${tone}>${check.status}<//>
        <div class="muted small">${check.detail}</div>`
    : html`<${Badge} tone=${tone} detail=${check.detail}>${check.status}<//>`;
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
      Add this as ${what} on the host, then run the check: commits only show as
      verified once the host lists the key and the email is verified there.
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
