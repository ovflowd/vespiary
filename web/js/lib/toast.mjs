import { signal } from '@preact/signals';

import { TOAST_ERROR_MS, TOAST_MS, TOASTS_KEPT } from './constants.mjs';

/** @import { Toast } from '../types.d.ts' */

/** Toasts on screen, oldest first. */
export const toasts = signal(/** @type {Toast[]} */ ([]));
let nextId = 1;

/**
 * Removes a toast before it goes away by itself.
 *
 * @param {number} id - The toast's id
 * @returns {void}
 */
export const dismiss = id => {
  toasts.value = toasts.value.filter(item => item.id !== id);
};

/**
 * Shows a short notification that goes away by itself (errors stay longer).
 *
 * @param {string} text - The message
 * @param {Toast['kind']} [kind] - `info`, `ok` or `danger`
 * @param {() => void} [undo] - Restores the previous value
 * @returns {number} The id for dismissing a superseded notification
 */
export const toast = (text, kind = 'info', undo) => {
  const id = nextId++;
  toasts.value = [
    ...toasts.value.slice(1 - TOASTS_KEPT),
    { id, kind, text, undo },
  ];
  setTimeout(
    () => dismiss(id),
    kind === 'danger' || undo ? TOAST_ERROR_MS : TOAST_MS
  );
  return id;
};

/**
 * Shows an error as a danger toast.
 *
 * @param {unknown} error - What was thrown
 * @returns {void}
 */
export const toastError = error => {
  toast(error instanceof Error ? error.message : String(error), 'danger');
};
