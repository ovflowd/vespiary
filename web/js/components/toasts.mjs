import { useLayoutEffect, useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { dismiss, toasts, toastError } from '../lib/toast.mjs';
import { IconButton } from './buttons.mjs';
import { openDialogs } from './dialog.mjs';
import { StartFailure } from './terms.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The toasts on screen, announced politely as they appear, errors at once.
 * Mount once. The list is the live region: a list item cannot take a live
 * role of its own without leaving the list. A modal dialog covers the page
 * and takes its clicks away, so the list moves into the top one.
 *
 * @returns {Markup} The toast list
 */
export const Toasts = () => {
  const home = useRef(/** @type {HTMLDivElement | null} */ (null));
  const list = useRef(/** @type {HTMLUListElement | null} */ (null));
  const dialog = openDialogs.value.at(-1);
  useLayoutEffect(() => {
    if (list.current) {
      (dialog ?? home.current)?.append(list.current);
    }
  }, [dialog]);

  return html`<div ref=${home}>
    <ul ref=${list} class="toasts" aria-live="polite" aria-relevant="additions">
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
            <${IconButton}
              label="Dismiss"
              onClick=${() => dismiss(item.id)}
              icon="close"
            />
          </li>`
      )}
    </ul>
  </div>`;
};
