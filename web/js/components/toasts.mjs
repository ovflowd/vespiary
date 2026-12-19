import { html } from '../lib/html.mjs';
import { dismiss, toasts } from '../lib/toast.mjs';
import { Icon } from './icons.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The toasts on screen, announced politely as they appear, errors at once.
 * Mount once. The list is the live region: a list item cannot take a live
 * role of its own without leaving the list.
 *
 * @returns {Markup} The toast list
 */
export const Toasts = () =>
  html`<ul class="toasts" aria-live="polite" aria-relevant="additions">
    ${toasts.value.map(
      item =>
        html`<li key=${item.id} class=${`toast ${item.kind}`}>
          <p role=${item.kind === 'danger' ? 'alert' : undefined}>
            ${item.text}
          </p>
          ${
            item.undo
              ? html`<button
                  type="button"
                  class="small"
                  onClick=${() => {
                    dismiss(item.id);
                    item.undo?.();
                  }}
                >
                  Undo
                </button>`
              : null
          }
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
