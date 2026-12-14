import { html } from '../lib/html.mjs';
import { dismiss, toasts } from '../lib/toast.mjs';
import { Icon } from './icons.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The toasts on screen, announced politely as they appear. Mount once.
 *
 * @returns {Markup} The toast list
 */
export const Toasts = () =>
  html`<ul class="toasts" aria-live="polite" aria-relevant="additions">
    ${toasts.value.map(
      item =>
        html`<li
          class=${`toast ${item.kind}`}
          role=${item.kind === 'danger' ? 'alert' : 'status'}
        >
          <p>${item.text}</p>
          <button
            type="button"
            class="ghost icon small"
            aria-label="Dismiss"
            onClick=${() => dismiss(item.id)}
          >
            <${Icon} name="close" />
          </button>
        </li>`
    )}
  </ul>`;
