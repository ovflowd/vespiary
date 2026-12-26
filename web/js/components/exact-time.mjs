import { ago } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { useTick } from '../lib/use-poll.mjs';
import { CopyButton } from './buttons/copy-button.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * How long ago something was, as plain text. For a row whose details show the
 * exact time, so that Tab goes from one row's controls to the next.
 *
 * @param {{ at: number }} props - Milliseconds since the epoch
 * @returns {Markup} e.g. `3 minutes ago`
 */
export const Ago = ({ at }) => {
  useTick();

  return html`<time datetime=${new Date(at).toISOString()}>${ago(at)}</time>`;
};

/**
 * Copies a time shown beside it, in a form other tools read.
 *
 * @param {{ at: number }} props - Milliseconds since the epoch
 * @returns {Markup} The button
 */
export const CopyTime = ({ at }) =>
  html`<${CopyButton}
    compact
    text=${new Date(at).toISOString()}
    name="Copy the time (ISO 8601)"
  />`;
