import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';

import { truncate } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { dismiss, holdToasts, toasts, toastError } from '../lib/toast.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { openDialogs } from './dialog.mjs';
import { StartFailure } from './terms.mjs';

/** @import { RefObject } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/** Moves to the Undo of the latest message: it ends the page's Tab order. */
const UNDO_SHORTCUT = 'Alt+Z';

/** @param {KeyboardEvent} event - Any key press */
const toUndo = event => {
  const undo = /** @type {HTMLElement | undefined} */ (
    Array.from(document.querySelectorAll('.toast-undo')).at(-1)
  );
  if (event.altKey && event.code === 'KeyZ' && undo) {
    event.preventDefault();
    undo.focus();
  }
};

/**
 * Keeps the toast list reachable while a modal owns focus.
 * @returns {{ home: RefObject<HTMLDivElement | null>; list: RefObject<HTMLUListElement | null> }} The home and list.
 */
const useToastList = () => {
  const home = useRef(/** @type {HTMLDivElement | null} */ (null));
  const list = useRef(/** @type {HTMLUListElement | null} */ (null));
  const dialog = openDialogs.value.at(-1);
  useEffect(() => {
    window.addEventListener('keydown', toUndo);
    return () => window.removeEventListener('keydown', toUndo);
  }, []);
  useLayoutEffect(() => {
    if (list.current) {
      (dialog ?? home.current)?.append(list.current);
    }
  }, [dialog]);
  return { home, list };
};

/**
 * The toasts on screen, announced politely as they appear, errors at once.
 * Mount once. The list is the live region: a list item cannot take a live
 * role of its own without leaving the list. A modal dialog covers the page
 * and takes its clicks away, so the list moves into the top one.
 *
 * @returns {Markup} The toast list
 */
export const Toasts = () => {
  const { home, list } = useToastList();

  return html`<div ref=${home}>
    <ul
      ref=${list}
      class="toasts"
      aria-label="Messages"
      aria-live=${toasts.value.some(item => item.kind === 'danger') ? 'assertive' : 'polite'}
      aria-relevant="additions"
      onPointerEnter=${() => holdToasts(true)}
      onPointerLeave=${(/** @type {PointerEvent} */ event) => holdToasts(/** @type {Element} */ (event.currentTarget).contains(document.activeElement))}
      onFocusIn=${() => holdToasts(true)}
      onFocusOut=${() => holdToasts(false)}
    >
      ${toasts.value.map(
        item =>
          html`<li class=${`toast ${item.kind}`}>
            <p>
              ${item.kind === 'danger' ? html`<${StartFailure} source=${{ error: item.text }} />` : item.text}
            </p>
            ${
              item.undo &&
              html`<button
                type="button"
                class="small toast-undo"
                aria-keyshortcuts=${UNDO_SHORTCUT}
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
              label=${`Dismiss “${truncate(item.text, 40)}”`}
              tooltip="Dismiss"
              onClick=${() => dismiss(item.id)}
              icon="close"
            />
          </li>`
      )}
    </ul>
  </div>`;
};
