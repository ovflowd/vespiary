import { signal } from '@preact/signals';
import { createContext } from 'preact';
import {
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from 'preact/hooks';

import {
  useClearDraft,
  useDraftSlot,
  useDraftValue,
} from '../lib/draft-scope.mjs';
import { newSubmitState, useSubmit } from '../lib/hooks.mjs';
import { classes, html } from '../lib/html.mjs';
import { FormActions, FormLock } from './fields.mjs';
import { Icon } from './icons.mjs';
import { usePrefixedId } from './ui.mjs';

/** @import { Signal } from '@preact/signals' */
/** @import { ConfirmOptions, ConfirmRequest, Markup, Submission } from '../types.d.ts' */

const DialogPending = createContext(
  /** @type {Signal<boolean> | null} */ (null)
);

/**
 * Keeps the dialog open until its form settles, and only completes the
 * submission if the form that started it is still mounted.
 *
 * @template T
 * @param {() => Promise<T>} save - The work to complete
 * @param {(value: T) => void} onSuccess - What to do with the result
 * @param {(() => void)} [onSaved] - Clear a retained draft even if the dialog has closed
 * @returns {Submission} The form's submit state
 */
export const useDialogSubmit = (save, onSuccess, onSaved) => {
  const state = useDraftSlot(
    onSaved ? 'submission' : undefined,
    newSubmitState
  );
  const pending = useContext(DialogPending);
  /** @param {boolean} value - Whether a submission is pending */
  const setPending = value => {
    if (pending) {
      pending.value = value;
    }
  };
  const updatePending = useCallback(setPending, [pending]);
  return useSubmit(save, {
    onSuccess,
    setPending: updatePending,
    retained: onSaved ? state.value : undefined,
    onSaved,
  });
};

/**
 * Saves a project with draft state retained across routes.
 * @template T
 * @param {() => Promise<T>} save - The project request
 * @param {(value: T) => void} onSuccess - What to do with the result on the current route
 * @returns {Submission & {labelDraft:[string,(text:string)=>void]}} The submission and unfinished label
 */
export const useProjectSubmit = (save, onSuccess) => {
  const [label, setLabel] = useDraftValue('pending-label', '');
  const submission = useDialogSubmit(
    async () => {
      if (label.trim()) {
        throw new Error(
          'You have an unfinished entry. Add or clear the label before saving.'
        );
      }
      return save();
    },
    onSuccess,
    useClearDraft(true)
  );
  return { ...submission, labelDraft: [label, setLabel] };
};

/**
 * @param {{ title: string, titleId: string, actions?: Markup, focusTitle?: boolean, focusClose?: boolean, pending: boolean, dismiss: () => void }} props
 * - Heading, actions, initial focus and dismissal
 * @returns {Markup} The modal header
 */
const DialogHeader = ({
  title,
  titleId,
  actions,
  focusTitle,
  focusClose,
  pending,
  dismiss,
}) =>
  html`<header>
    <h2 id=${titleId} tabindex=${focusTitle ? '-1' : undefined}>${title}</h2>
    ${actions ? html`<div class="row">${actions}</div>` : null}
    <button
      type="button"
      class="small icon ghost"
      autofocus=${focusClose}
      aria-label="Close"
      disabled=${pending}
      onClick=${dismiss}
    >
      <${Icon} name="close" />
    </button>
  </header>`;

const LOCKED_FORM = '.form-lock:disabled';

/**
 * Tracks nested forms that can change their lock without re-rendering the modal.
 * @param {{ current: HTMLDialogElement | null }} ref - The modal element
 * @param {boolean} open - Whether content is mounted
 * @returns {boolean} Whether a form has locked its controls
 */
const useDialogFormLock = (ref, open) => {
  const [locked, setLocked] = useState(false);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) {
      return;
    }

    /** Updates the header after a nested form changes. */
    const sync = () => setLocked(Boolean(dialog.querySelector(LOCKED_FORM)));
    const observer = new MutationObserver(sync);
    observer.observe(dialog, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['disabled'],
    });
    sync();
    return () => observer.disconnect();
  }, [open]);

  return locked;
};

/**
 * The body of an open modal: a form when the modal submits, a plain container
 * otherwise.
 *
 * @param
 * {{ header: Markup, children: Markup, onSubmit?: (event: SubmitEvent) => void, busy?: boolean }}
 * props - Header, content, submit handler and whether saving
 * @returns {Markup} The body
 */
const ModalBody = ({ header, children, onSubmit, busy }) => {
  if (!onSubmit) {
    return html`<div class="dialog-body">${header}${children}</div>`;
  }

  /** @param {SubmitEvent} event - The form's submit event */
  const submit = event => {
    event.preventDefault();
    onSubmit(event);
  };

  return html`<form onSubmit=${submit}>
    ${header}
    ${busy === undefined ? children : html`<${FormLock} busy=${busy}>${children}<//>`}
  </form>`;
};

/**
 * Modal on the native <dialog> element: focus is trapped and Escape closes it,
 * natively.
 *
 * @param
 * {{ open: boolean, title: Markup, onClose: () => void, children: Markup, wide?: boolean | 'full', onSubmit?: (event: SubmitEvent) => void, keepMounted?: boolean, busy?: boolean, actions?: Markup, focusTitle?: boolean, focusClose?: boolean, class?: string }}
 * props - Whether it is open, its title, close handler, content, width
 * (`full` for nearly the whole screen), `onSubmit` to make the body a form,
 * `busy` to lock that form during saves,
 * small buttons beside the title, `focusTitle` to focus the title on open
 * instead of the first control, for a dialog whose first control is a link
 * or a copy button that should not look picked, `focusClose` to start on Close,
 * `keepMounted` to preserve form state on close, and extra classes
 * @returns {Markup} The dialog element
 */
export const Modal = ({
  open,
  title,
  onClose,
  children,
  wide,
  onSubmit,
  busy,
  actions,
  focusTitle,
  focusClose,
  keepMounted,
  class: extra,
}) => {
  const ref = useRef(/** @type {HTMLDialogElement | null} */ (null));
  const [pending] = useState(() => signal(false));
  const titleId = usePrefixedId('dialog');
  const formLocked = useDialogFormLock(ref, open);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (open && dialog?.isConnected && !dialog.open) {
      dialog.showModal();
      if (focusTitle) {
        /** @type {HTMLElement | null} */ (
          dialog.querySelector(`#${CSS.escape(titleId)}`)
        )?.focus();
      }
    } else if (!open && dialog?.open) {
      dialog.close();
    }
  }, [open]);

  /** Dismisses the dialog when its submission allows it. */
  const dismiss = () => {
    if (!busy && !pending.peek() && !ref.current?.querySelector(LOCKED_FORM)) {
      onClose();
    }
  };
  const header = html`<${DialogHeader}
    ...${{ title, titleId, actions, focusTitle, focusClose, pending: busy || formLocked || pending.value, dismiss }}
  />`;

  /** @param {Event} event - A request to close the dialog */
  const cancel = event => {
    event.preventDefault();
    dismiss();
  };

  return html`<dialog
    ref=${ref}
    class=${classes(wide && 'wide', wide === 'full' && 'full', extra)}
    aria-labelledby=${titleId}
    onClose=${() => open && ref.current?.isConnected && !ref.current.open && dismiss()}
    onCancel=${cancel}
  >
    ${open || keepMounted ? html`<${DialogPending.Provider} value=${pending}><${ModalBody} header=${header} onSubmit=${onSubmit} busy=${busy}>${children}<//><//>` : null}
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
  pending.value = { ...options, resolve };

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
  const { dismissLabel, confirmLabel = 'Confirm' } = request ?? {};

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
      <button
        type="button"
        autofocus=${Boolean(dismissLabel)}
        onClick=${() => finish(false)}
      >
        ${dismissLabel ?? 'Cancel'}
      </button>
      <button
        type="submit"
        class=${request?.danger ? 'danger solid' : 'primary'}
        disabled=${blocked}
      >
        ${confirmLabel}
      </button>
    <//>
  <//>`;
};
