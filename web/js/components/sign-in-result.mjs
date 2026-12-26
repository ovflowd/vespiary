import { useLayoutEffect, useRef } from 'preact/hooks';

import { sentence } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { loginStatus } from '../lib/login.mjs';
import { FormActions } from './fields/form-actions.mjs';
import { Icon } from './icons.mjs';

/** @import { Markup } from '../types.d.ts' */

const ICONS = /** @type {Record<string, string>} */ ({
  done: 'check',
  expired: 'clock',
  cancelled: 'close',
});

/**
 * How a sign-in ended: one sentence, a line below only when it adds
 * something, and the way on.
 *
 * @param {{ session: { state: string, detail?: string | null }, done: string, next?: string | null, onClose: () => void, onRetry: () => void }} props - The
 * ended sign-in, what to say when it worked, what happens next, and the close
 * and start-over handlers
 * @returns {Markup} The result
 */
export const SignInResult = ({ session, done, next, onClose, onRetry }) => {
  const { state } = session;
  const { text, tone } = loginStatus(session);
  const ok = state === 'done';
  const detail = session.detail ?? '';
  // The sentence above already says these, whatever words the node has for them.
  const said = state === 'expired' || detail === 'cancelled';
  const reason = said ? null : sentence(detail);
  const line = ok ? next : reason;
  const main = useRef(/** @type {HTMLButtonElement | null} */ (null));
  // The button that had the focus went away with the running sign-in.
  useLayoutEffect(() => main.current?.focus(), []);

  return html`<div class="sign-in-result">
      <span class=${`status-mark ${tone}`}
        ><${Icon} name=${ICONS[state] ?? 'alert'}
      /></span>
      <p>${ok ? done : text}</p>
      ${line ? html`<p class="muted small">${line}</p>` : null}
    </div>
    <${FormActions}>
      ${ok ? null : html`<button type="button" onClick=${onClose}>Close</button>`}
      <button
        type="button"
        class="primary"
        ref=${main}
        onClick=${ok ? onClose : onRetry}
      >
        ${ok ? 'Done' : html`<${Icon} name="refresh" />Try again`}
      </button>
    <//>`;
};
