import { signal } from "@preact/signals";

/** @typedef {{ id: number, kind: 'info' | 'ok' | 'danger', text: string }} Toast */

export const toasts = signal(/** @type {Toast[]} */ ([]));
let nextId = 1;

/** @param {number} id */
export function dismiss(id) {
  toasts.value = toasts.value.filter((item) => item.id !== id);
}

/**
 * @param {string} text
 * @param {Toast['kind']} [kind]
 */
export function toast(text, kind = "info") {
  const id = nextId++;
  toasts.value = [...toasts.value.slice(-4), { id, kind, text }];
  setTimeout(() => dismiss(id), kind === "danger" ? 10_000 : 5000);
}

/** @param {unknown} error */
export function toastError(error) {
  toast(error instanceof Error ? error.message : String(error), "danger");
}
