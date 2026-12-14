import { signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";

import { html } from "../lib/html.js";
import { Icon } from "./icons.js";
import { useId } from "./ui.js";

/**
 * Modal on the native <dialog> element: focus is trapped and Escape closes it, natively.
 * @param {{ open: boolean, title: string, onClose: () => void, children: any, wide?: boolean,
 *   onSubmit?: (event: SubmitEvent) => void }} props  with `onSubmit` the body is a <form>
 */
export function Modal({ open, title, onClose, children, wide, onSubmit }) {
  const ref = useRef(/** @type {HTMLDialogElement | null} */ (null));
  const titleId = useId("dialog");

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  const header = html`<header>
    <h2 id=${titleId}>${title}</h2>
    <button type="button" class="ghost icon" aria-label="Close" onClick=${onClose}><${Icon} name="close" /></button>
  </header>`;

  return html`<dialog
    ref=${ref}
    class=${wide ? "wide" : undefined}
    aria-labelledby=${titleId}
    onClose=${() => open && onClose()}
    onCancel=${(/** @type {Event} */ event) => {
      event.preventDefault();
      onClose();
    }}
  >
    ${
      open
        ? onSubmit
          ? html`<form
              onSubmit=${(/** @type {SubmitEvent} */ event) => {
                event.preventDefault();
                onSubmit(event);
              }}
            >
              ${header}${children}
            </form>`
          : html`<div class="dialog-body">${header}${children}</div>`
        : null
    }
  </dialog>`;
}

/**
 * @typedef {object} ConfirmRequest
 * @property {string} title
 * @property {any} body
 * @property {string} confirmLabel
 * @property {boolean} danger
 * @property {string | null} typed   the user must type this text to confirm (destructive actions)
 * @property {(ok: boolean) => void} resolve
 */

const pending = signal(/** @type {ConfirmRequest | null} */ (null));

/**
 * Asks for confirmation in a modal; resolves true when confirmed.
 * @param {{ title: string, body?: any, confirmLabel?: string, danger?: boolean, typed?: string }} options
 * @returns {Promise<boolean>}
 */
export function confirmAction(options) {
  return new Promise((resolve) => {
    pending.value?.resolve(false);
    pending.value = {
      title: options.title,
      body: options.body ?? null,
      confirmLabel: options.confirmLabel ?? "Confirm",
      danger: options.danger ?? false,
      typed: options.typed ?? null,
      resolve,
    };
  });
}

/** Renders the confirmation dialog requested through `confirmAction`. Mount once. */
export function ConfirmHost() {
  const request = pending.value;
  const [typed, setTyped] = useState("");
  const inputId = useId("confirm");

  /** @param {boolean} ok */
  const finish = (ok) => {
    request?.resolve(ok);
    pending.value = null;
    setTyped("");
  };

  const blocked = Boolean(request?.typed) && typed.trim() !== request?.typed;
  return html`<${Modal}
    open=${Boolean(request)}
    title=${request?.title ?? ""}
    onClose=${() => finish(false)}
    onSubmit=${() => !blocked && finish(true)}
  >
    ${request?.body ? html`<div>${request.body}</div>` : null}
    ${
      request?.typed
        ? html`<div class="field">
            <label for=${inputId}>Type <code>${request.typed}</code> to confirm</label>
            <input
              id=${inputId}
              value=${typed}
              autocomplete="off"
              onInput=${(/** @type {any} */ event) => setTyped(event.currentTarget.value)}
            />
          </div>`
        : null
    }
    <div class="actions">
      <button type="button" onClick=${() => finish(false)}>Cancel</button>
      <button type="submit" class=${request?.danger ? "danger solid" : "primary"} disabled=${blocked}>
        ${request?.confirmLabel}
      </button>
    </div>
  <//>`;
}
