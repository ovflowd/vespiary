import { signal } from '@preact/signals';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';
import { FormActions } from './fields.mjs';
import { Icon } from './icons.mjs';
import { usePrefixedId } from './ui.mjs';

/** @import { ConfirmOptions, ConfirmRequest, Markup } from '../types.d.ts' */

/**
 * The body of an open modal: a form when the modal submits, a plain container
 * otherwise.
 *
 * @param
 * {{ header: Markup, children: Markup, onSubmit?: (event: SubmitEvent) => void }}
 * props - Header, content and the submit handler
 * @returns {Markup} The body
 */
const ModalBody = ({ header, children, onSubmit }) => {
  if (!onSubmit) {
    return html`<div class="dialog-body">${header}${children}</div>`;
  }

  /** @param {SubmitEvent} event - The form's submit event */
  const submit = event => {
    event.preventDefault();
    onSubmit(event);
  };

  return html`<form onSubmit=${submit}>${header}${children}</form>`;
};

/**
 * Modal on the native <dialog> element: focus is trapped and Escape closes it,
 * natively.
 *
 * @param
 * {{ open: boolean, title: Markup, onClose: () => void, children: Markup, wide?: boolean | 'full', onSubmit?: (event: SubmitEvent) => void, actions?: Markup, focusTitle?: boolean, focusClose?: boolean, class?: string }}
 * props - Whether it is open, its title, close handler, content, width
 * (`full` for nearly the whole screen), `onSubmit` to make the body a form,
 * small buttons beside the title, `focusTitle` to focus the title on open
 * instead of the first control, for a dialog whose first control is a link
 * or a copy button that should not look picked, `focusClose` to start on Close, and extra classes
 * @returns {Markup} The dialog element
 */
export const Modal = ({
  open,
  title,
  onClose,
  children,
  wide,
  onSubmit,
  actions,
  focusTitle,
  focusClose,
  class: extra,
}) => {
  const ref = useRef(/** @type {HTMLDialogElement | null} */ (null));
  const titleId = usePrefixedId('dialog');

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (open && dialog?.isConnected && !dialog.open) {
      dialog.showModal();
      if (focusTitle) {
        /** @type {HTMLElement | null} */ (
          dialog.querySelector(`#${CSS.escape(titleId)}`)
        )?.focus();
      }
    }

    if (!open && dialog?.open) {
      dialog.close();
    }
  }, [open]);

  const header = html`<header>
    <h2 id=${titleId} tabindex=${focusTitle ? '-1' : undefined}>${title}</h2>
    ${actions ? html`<div class="row">${actions}</div>` : null}
    <button
      type="button"
      class="small icon ghost"
      autofocus=${focusClose}
      aria-label="Close"
      onClick=${onClose}
    >
      <${Icon} name="close" />
    </button>
  </header>`;

  /** @param {Event} event - Escape pressed; the modal closes through `onClose` */
  const cancel = event => {
    event.preventDefault();
    onClose();
  };

  return html`<dialog
    ref=${ref}
    class=${classes(wide && 'wide', wide === 'full' && 'full', extra)}
    aria-labelledby=${titleId}
    onClose=${() => open && ref.current?.isConnected && !ref.current.open && onClose()}
    onCancel=${cancel}
  >
    ${open ? html`<${ModalBody} header=${header} onSubmit=${onSubmit}>${children}<//>` : null}
  </dialog>`;
};

/**
 * The buttons at the bottom of a dialog form: cancel, and the submit button.
 *
 * @param {{ onCancel: () => void, label: Markup, disabled?: boolean }} props
 * - Cancel handler, submit label, and whether submitting is blocked
 * @returns {Markup} The action row
 */
export const DialogActions = ({ onCancel, label, disabled }) =>
  html`<${FormActions}>
    <button type="button" onClick=${onCancel}>Cancel</button>
    <button type="submit" class="primary" disabled=${disabled}>${label}</button>
  <//>`;

/**
 * @param {ConfirmRequest|null} request - Active request
 * @param {string} typed - Current input
 */
const needsConfirmation = (request, typed) =>
  request?.checkbox
    ? typed !== 'checked'
    : Boolean(request?.typed) && typed.trim() !== request?.typed;
const pending = signal(/** @type {ConfirmRequest | null} */ (null));

/**
 * Asks for confirmation in a modal. A newer request answers the open one with
 * false.
 *
 * @param {ConfirmOptions} options - Title, body, button label, tone and the
 * text to type
 * @returns {Promise<boolean>} True when confirmed
 */
export const confirmAction = options => {
  /** @type {PromiseWithResolvers<boolean>} */
  const { promise, resolve } = Promise.withResolvers();
  pending.value?.resolve(false);
  pending.value = {
    checkbox: options.checkbox,
    title: options.title,
    body: options.body ?? null,
    confirmLabel: options.confirmLabel ?? 'Confirm',
    danger: options.danger ?? false,
    typed: options.typed ?? null,
    resolve,
  };

  return promise;
};

/**
 * The field of a confirmation that must be typed.
 *
 * @param {{ text: string, value: string, onInput: (value: string) => void }}
 * props - The text to type, what was typed and the change handler
 * @returns {Markup} The field
 */
const TypedConfirmation = ({ text, value, onInput }) => {
  const inputId = usePrefixedId('confirm');

  return html`<div class="field">
    <label for=${inputId}>Type <code>${text}</code> to confirm</label>
    <input
      id=${inputId}
      value=${value}
      autocomplete="off"
      onInput=${(/** @type {Event} */ event) => onInput(/** @type {HTMLInputElement} */ (event.currentTarget).value)}
    />
  </div>`;
};

/**
 * Renders the confirmation dialog requested through `confirmAction`. Mount
 * once.
 *
 * @returns {Markup} The confirmation modal
 */
export const ConfirmHost = () => {
  const request = pending.value;
  // What was typed belongs to the request it was typed for: one that
  // replaces it starts empty.
  const [entry, setEntry] = useState(
    /** @type {{ request: ConfirmRequest | null, text: string }} */ ({
      request: null,
      text: '',
    })
  );
  const typed = entry.request === request ? entry.text : '';
  /** @param {string} text - What is typed now */
  const setTyped = text => setEntry({ request, text });

  /** @param {boolean} ok - The answer */
  const finish = ok => {
    request?.resolve(ok);
    pending.value = null;
    setEntry({ request: null, text: '' });
  };

  const blocked = needsConfirmation(request, typed);

  return html`<${Modal}
    open=${Boolean(request)}
    title=${request?.title ?? ''}
    onClose=${() => finish(false)}
    onSubmit=${() => !blocked && finish(true)}
  >
    ${request?.body ? html`<div>${request.body}</div>` : null}
    ${request?.checkbox ? html`<label><input type="checkbox" required checked=${typed === 'checked'} onChange=${(/** @type {Event} */ event) => setTyped(/** @type {HTMLInputElement} */ (event.currentTarget).checked ? 'checked' : '')} />${request.checkbox}</label>` : null}
    ${request?.typed ? html`<${TypedConfirmation} text=${request.typed} value=${typed} onInput=${setTyped} />` : null}
    <${FormActions}>
      <button type="button" onClick=${() => finish(false)}>Cancel</button>
      <button
        type="submit"
        class=${request?.danger ? 'danger solid' : 'primary'}
        disabled=${blocked}
      >
        ${request?.confirmLabel}
      </button>
    <//>
  <//>`;
};
