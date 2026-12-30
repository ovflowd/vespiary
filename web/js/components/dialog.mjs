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
import { classes, html } from '../lib/html.mjs';
import { useModalFocus } from '../lib/use-modal-focus.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { newSubmitState, useSubmit } from '../lib/use-submit.mjs';
import { BulkFooter, BulkTargets } from './bulk-confirmation.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { FormActions } from './fields/form-actions.mjs';
import { FormLock } from './fields/form-lock.mjs';

export { openDialogs } from '../lib/use-modal-focus.mjs';

/** @import { RefObject } from 'preact' */
/** @import { BulkConfirmationProps } from './bulk-confirmation.mjs' */
/** @import { Signal } from '@preact/signals' */
/** @import { ConfirmOptions, ConfirmRequest, Markup, Submission } from '../types.d.ts' */

const DismissGuard = createContext(
  /** @type {((close: () => void) => Promise<void>) | null} */ (null)
);

/**
 * @param {{onCancel:()=>void, children:Markup}} props - Footer cancellation inside or outside a modal
 * @returns {Markup} Markup for the cancel button.
 */
export const CancelButton = ({ onCancel, children }) => {
  const guard = useContext(DismissGuard);
  return html`<button
    type="button"
    onClick=${guard ? () => guard(onCancel) : onCancel}
  >
    ${children}
  </button>`;
};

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
 * @param {{ title: string, titleId: string, actions?: Markup, focusClose?: boolean, pending: boolean, dismiss: () => void }} props
 * - Heading, actions, initial focus and dismissal
 * @returns {Markup} The modal header
 */
const DialogHeader = ({
  title,
  titleId,
  actions,
  focusClose,
  pending,
  dismiss,
}) =>
  html`<header>
    <h2 id=${titleId} tabindex="-1">${title}</h2>
    <div class="row control-row" data-size="small">
      ${actions}
      <${IconButton}
        autofocus=${focusClose}
        label="Close"
        consumeEscape=${false}
        disabled=${pending}
        onClick=${dismiss}
        icon="close"
      />
    </div>
  </header>`;

const LOCKED_FORM = '.form-lock:disabled';

/**
 * Tracks nested forms that can change their lock without re-rendering the modal.
 * @param {{ current: HTMLDialogElement | null }} ref - The modal element
 * @param {boolean} open - Whether content is mounted
 * @returns {{locked:boolean,editing:boolean}} Nested form state
 */
const useDialogFormLock = (ref, open) => {
  const [editing, setEditing] = useState(false);
  const [locked, setLocked] = useState(false);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) {
      return;
    }

    /** Updates the header after a nested form changes. */
    const sync = () => {
      setLocked(Boolean(dialog.querySelector(LOCKED_FORM)));
      setEditing(Boolean(dialog.querySelector('.md-editor[data-document]')));
    };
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

  return { locked, editing };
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

/** @param {{current:HTMLDialogElement|null}} ref - Dialog
 * @param {boolean} open - Open state
 * @param {boolean} editing - Contains a document
 * @param {{size?:string,actions?:Markup}} props - Size and actions
 * @returns {{ controls: any; dimension: string | undefined; dirty: RefObject<boolean> }} The controls, dimension and dirty.
 */
const useDimensions = (ref, open, editing, { size, actions }) => {
  const [expanded, setExpanded] = useState(false);
  const normal = size ?? (editing ? 'xl' : undefined);
  const fullscreen = expanded
    ? normal !== 'fullscreen'
    : normal === 'fullscreen';
  const restored = normal === 'fullscreen' ? 'xl' : normal;
  const dimension = fullscreen ? 'fullscreen' : restored;
  const toggle = fullscreen ? 'Exit fullscreen' : 'Fullscreen';
  const dirty = useRef(false);
  useLayoutEffect(() => {
    dirty.current = false;
    setExpanded(false);
    const dialog = ref.current;
    /** A successful save starts a fresh draft. */
    const saved = () => {
      dirty.current = false;
    };
    /** Track toolbar and chip changes as well as native edits. */
    const changed = () => {
      dirty.current = true;
    };
    dialog?.addEventListener('draftchange', changed);
    dialog?.addEventListener('draftsaved', saved);
    return () => {
      dialog?.removeEventListener('draftsaved', saved);
      dialog?.removeEventListener('draftchange', changed);
    };
  }, [open]);

  const controls =
    editing || size
      ? html`${actions}<${IconButton}
            class="dialog-size"
            label=${toggle}
            icon=${fullscreen ? 'minimize' : 'maximize'}
            onClick=${() => setExpanded(!expanded)}
          />`
      : actions;
  return { controls, dimension, dirty };
};

/**
 * Ask before abandoning an edited document.
 * @returns {Promise<boolean>} Whether the user chose to discard their edits.
 */
const confirmDiscard = () =>
  confirmAction({
    title: 'Discard unsaved changes?',
    body: 'Your draft will be lost.',
    confirmLabel: 'Discard',
    dismissLabel: 'Keep editing',
    danger: true,
  });

/**
 * Modal on the native <dialog> element: focus is trapped and Escape closes it,
 * natively.
 *
 * @param
 * {{ open: boolean, title: Markup, onClose: () => void, children: Markup, size?:'sm'|'md'|'lg'|'xl'|'fullscreen',wide?: boolean | 'full', onSubmit?: (event: SubmitEvent) => void, keepMounted?: boolean, busy?: boolean, actions?: Markup, focusTitle?: boolean, focusClose?: boolean, class?: string, role?: 'alertdialog', describedBy?: string }}
 * props - Whether it is open, its title, close handler, content, width
 * (`full` for nearly the whole screen), `onSubmit` to make the body a form,
 * `busy` to lock that form during saves,
 * small buttons beside the title, `focusTitle` to start on the title instead
 * of the first field, `focusClose` to start on Close,
 * `keepMounted` to preserve form state on close, extra classes, and the role
 * and description of a dialog that asks something
 * @returns {Markup} The dialog element
 */
export const Modal = props => {
  const { open, onClose, wide, busy } = props;
  const ref = useRef(/** @type {HTMLDialogElement | null} */ (null));
  const [pending] = useState(() => signal(false));
  const titleId = usePrefixedId('dialog');
  const { locked: formLocked, editing } = useDialogFormLock(ref, open);
  const size = useDimensions(ref, open, editing, props);
  const { dirty } = size;
  useModalFocus(ref, open, titleId, props.focusTitle);
  /** @param {()=>void} close - Dismissal requested by the header or footer */
  const guard = async close => {
    if (!busy && !pending.peek() && !ref.current?.querySelector(LOCKED_FORM)) {
      const retained = ref.current?.querySelector('[data-draft-retained]');
      if (editing && dirty.current && !retained) {
        const discard = await confirmDiscard();
        if (!discard) {
          return;
        }
      }
      close();
    }
  };
  /**
   * Close from the header or Escape.
   * @returns {Promise<void>} Completion of the event handler.
   */
  const dismiss = () => guard(onClose);
  const header = html`<${DialogHeader}
    ...${{ title: props.title, titleId, actions: size.controls, focusClose: props.focusClose, pending: busy || formLocked || pending.value, dismiss }}
  />`;

  return html`<dialog
    ref=${ref}
    data-size=${size.dimension}
    onInput=${() => {
      dirty.current = true;
    }}
    class=${classes(wide && 'wide', wide === 'full' && 'full', props.class)}
    role=${props.role}
    aria-labelledby=${titleId}
    aria-describedby=${props.describedBy}
    onClose=${() => open && ref.current?.isConnected && !ref.current.open && dismiss()}
    onCancel=${(/** @type {Event} */ event) => {
      event.preventDefault();
      void dismiss();
    }}
  >
    ${
      open || props.keepMounted
        ? html`<${DialogPending.Provider} value=${pending}
            ><${DismissGuard.Provider} value=${guard}
              ><${ModalBody}
                header=${header}
                onSubmit=${props.onSubmit}
                busy=${busy}
                >${props.children}<//
              ><//
            ><//
          >`
        : null
    }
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
    <${CancelButton} onCancel=${onCancel}>Cancel<//>
    <button type="submit" class="primary" disabled=${disabled}>${label}</button>
  <//>`;

/**
 * @param {BulkConfirmationProps} props - Reviewed targets and the action they will receive
 * @returns {Markup} A compact confirmation for a group of targets
 */
export function BulkConfirmation(props) {
  const descriptionId = usePrefixedId('bulk-effect');
  const { close, dismissLabel = 'Cancel' } = props;
  return html`<${Modal}
    open
    focusTitle
    role=${props.role}
    class="bulk-confirmation"
    title=${props.title}
    describedBy=${descriptionId}
    busy=${props.busy ?? false}
    onClose=${close}
    onSubmit=${props.submit}
  >
    <p id=${descriptionId} class="bulk-effect">${props.description}</p>
    ${props.scope}
    <${BulkTargets} ...${props} />
    ${props.children}
    ${props.error && html`<p class="error bulk-effect" role="alert">${props.error}</p>`}
    <${BulkFooter}
      ...${props}
      cancel=${html`<${CancelButton} onCancel=${close}>${dismissLabel}<//>`}
    />
  <//>`;
}

/**
 * @param {ConfirmRequest|null} request - Active request
 * @param {string} typed - Current input
 * @returns {boolean} Whether the check passes for current input.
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

/** @typedef {{ typed: string, setTyped: (text: string) => void }} Typed */

/**
 * What a confirmation says, and what it asks for besides a press.
 *
 * @param {{ request: ConfirmRequest, bodyId: string } & Typed} props - The
 * request, the id its text is named by, and what was typed so far
 * @returns {Markup} The text and its field
 */
const ConfirmBody = ({ request, bodyId, typed, setTyped }) =>
  html`${request.body ? html`<div id=${bodyId}>${request.body}</div>` : null}
  ${request.checkbox ? html`<label><input type="checkbox" required checked=${typed === 'checked'} onChange=${(/** @type {Event} */ event) => setTyped(/** @type {HTMLInputElement} */ (event.currentTarget).checked ? 'checked' : '')} />${request.checkbox}</label>` : null}
  ${request.typed ? html`<${TypedConfirmation} text=${request.typed} value=${typed} onInput=${setTyped} />` : null}`;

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
  /**
   * @param {string} text - What is typed now
   * @returns {void} No return value.
   */
  const setTyped = text => setEntry({ request, text });

  /** @param {boolean} ok - The answer */
  const finish = ok => {
    request?.resolve(ok);
    pending.value = null;
    setEntry({ request: null, text: '' });
  };

  const blocked = needsConfirmation(request, typed);
  const bodyId = usePrefixedId('confirm');
  const cancel = finish.bind(null, false);

  if (request?.bulk) {
    return html`<${BulkConfirmation}
      ...${request.bulk}
      role=${request.danger ? 'alertdialog' : undefined}
      title=${request.title}
      confirmLabel=${request.confirmLabel ?? 'Confirm'}
      dismissLabel=${request.dismissLabel}
      danger=${request.danger}
      disabled=${blocked}
      close=${cancel}
      submit=${() => !blocked && finish(true)}
    >
      <${ConfirmBody} ...${{ request, bodyId, typed, setTyped }} />
    <//>`;
  }

  return html`<${Modal}
    open=${Boolean(request)}
    title=${request?.title ?? ''}
    onClose=${cancel}
    onSubmit=${() => !blocked && finish(true)}
    role=${request?.danger ? 'alertdialog' : undefined}
    describedBy=${request?.body ? bodyId : undefined}
  >
    ${
      request &&
      html`<${ConfirmBody}
          ...${{ request, bodyId, typed, setTyped }}
        /><${BulkFooter}
          confirmLabel=${request.confirmLabel ?? 'Confirm'}
          danger=${request.danger}
          disabled=${blocked}
          cancel=${html`<button type="button" autofocus=${!needsConfirmation(request, '')} onClick=${cancel}>${request.dismissLabel ?? 'Cancel'}</button>`}
        />`
    }
  <//>`;
};
