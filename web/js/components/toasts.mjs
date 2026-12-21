import { html } from '../lib/html.mjs';
import { dismiss, toasts, toastError } from '../lib/toast.mjs';
import { Icon } from './icons.mjs';
import { StartFailure } from './terms.mjs';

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
        html`<li class=${`toast ${item.kind}`}>
          <p role=${item.kind === 'danger' ? 'alert' : undefined}>
            ${item.kind === 'danger' ? html`<${StartFailure} source=${{ error: item.text }} />` : item.text}
          </p>
          ${
            item.undo &&
            html`<button
              class="small"
              onClick=${async () => {
                dismiss(item.id);
                try {
                  await item.undo?.();
                } catch (error) {
                  toastError(error);
                }
              }}
            >
              Undo
            </button>`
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
