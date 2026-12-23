import { signal } from '@preact/signals';

import {
  TOAST_ERROR_MS,
  TOAST_MS,
  TOAST_UNDO_MS,
  TOASTS_KEPT,
} from './constants.mjs';

/** @import { Toast } from '../types.d.ts' */

/** Toasts on screen, oldest first. */
export const toasts = signal(/** @type {Toast[]} */ ([]));
let nextId = 1;

/** Whether someone points at the toasts or has focus in them. */
let held = false;
/** Toasts whose time ran out while they were held. @type {Set<number>} */
const overdue = new Set();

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
 * Keeps the toasts on screen while someone points at them or has focus there.
 *
 * @param {boolean} hold - Whether to keep them
 * @returns {void}
 */
export const holdToasts = hold => {
  held = hold;
  if (!held) {
    for (const id of overdue) {
      dismiss(id);
    }
    overdue.clear();
  }
};

/** @param {number} id - A toast whose time is up */
const expire = id => {
  if (held) {
    overdue.add(id);
  } else {
    dismiss(id);
  }
};

/**
 * Shows a short notification that goes away by itself. Errors stay longer,
 * and one with an undo long enough to reach it.
 *
 * @param {string} text - The message
 * @param {Toast['kind']} [kind] - `info`, `ok` or `danger`
 * @param {Toast['undo']} [undo] - Reverse a completed edit
 * @returns {void}
 */
export const toast = (text, kind = 'info', undo) => {
  const id = nextId++;
  toasts.value = [
    ...toasts.value.slice(1 - TOASTS_KEPT),
    { id, kind, text, ...(undo ? { undo } : {}) },
  ];
  const plain = kind === 'danger' ? TOAST_ERROR_MS : TOAST_MS;
  setTimeout(() => expire(id), undo ? TOAST_UNDO_MS : plain);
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
