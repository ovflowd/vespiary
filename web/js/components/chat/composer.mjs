import { useRef, useState } from 'preact/hooks';

import { chatPaste } from '../../lib/chat-paste.mjs';
import { failureText } from '../../lib/chat/messages.mjs';
import { coarsePointer } from '../../lib/chat/preferences.mjs';
import { chatGeneration } from '../../lib/chat/state.mjs';
import { html } from '../../lib/html.mjs';
import { usePrefixedId } from '../../lib/use-prefixed-id.mjs';
import { IconButton } from '../buttons/icon-button.mjs';
import { MarkdownField } from '../markdown-field.mjs';
import {
  CommandList,
  commandNotice,
  useCommandPicker,
} from './command-picker.mjs';
import { FileChip } from './file-chip.mjs';
import { uploadUrl } from './message.mjs';
import {
  ReferenceSuggestions,
  useReferencePicker,
} from './reference-suggestions.mjs';
import { useAttachments, useKept } from './use-attachments.mjs';

/** @import { searchReferences } from '../../lib/references.mjs' */
/** @import { Signal } from '@preact/signals' */
/** @import { ChatCommand, ChatFile, Markup } from '../../types.d.ts' */

/** @typedef {(file: File, abort?: AbortSignal) => Promise<NonNullable<ChatFile['upload']>>} Uploader */

/**
 * @typedef {object} ComposerProps
 * @property {(text: string, uploads: string[]) => Promise<void>} onSend -
 * Sends a message
 * @property {typeof searchReferences} [referenceSearch] - Reference directory
 * @property {ChatCommand[]} [commands] - The commands for suggestions
 * @property {{ current: HTMLTextAreaElement | null }} [inputRef] - The text
 * box
 * @property {Uploader} [upload] - What uploads a file
 * @property {(id: string) => string} [uploadSrc] - Where uploads are served
 * @property {ChatFile[]} [initialFiles] - Chips to start with, for the catalog
 * @property {string} [initialText] - Text to start with, for the catalog
 * @property {string} [initialError] - An error to start with, for the catalog
 * @property {(id: string) => Promise<void>} [discard] - Deletes an upload
 * @property {boolean} [canAttach] - Whether the person may attach files
 * @property {{ current: ((files: File[]) => void) | null }} [adderRef] - Set
 * to the panel's drop handler
 * @property {Signal<boolean>} [sending] - Keeps the send guard across mounts
 * @property {Signal<string>} [draft] - Keeps the text while the panel is
 * closed
 * @property {Signal<ChatFile[]>} [files] - Keeps the files while the panel
 * is closed
 */

/**
 * Sending: the text, the error of the last try, and whether one runs.
 *
 * @param {ComposerProps} props - What sends, and the initial values
 * @param {ReturnType<typeof useAttachments>} attachments - The files
 * @returns {{ text: string, setText: (text: string) => void, error: string, busy: boolean, empty: boolean, uploading: boolean, send: () => Promise<void> }}
 * The state, and what sends
 */
const useSend = (props, attachments) => {
  const [text, setText] = useKept(props.draft, props.initialText ?? '');
  const [error, setError] = useState(props.initialError ?? '');
  const [busy, setBusy] = useKept(props.sending, false);
  const uploading = attachments.files.some(file => file.state === 'uploading');
  const ready = attachments.files.filter(file => file.state === 'ready');
  const empty = !text.trim() && ready.length === 0;

  /**
   * Sends the text and the uploaded files.
   *
   * @returns {Promise<void>}
   */
  const send = async () => {
    if (empty || (props.sending?.peek() ?? busy) || uploading) {
      return;
    }

    const generation = chatGeneration;
    const keys = new Set(ready.map(file => file.key));
    setBusy(true);
    setError('');

    try {
      await props.onSend(
        text.trim(),
        ready.map(file => file.upload?.id ?? '')
      );
      if (generation === chatGeneration) {
        setText(current => (current === text ? '' : current));
        attachments.clearSent(keys);
      }
    } catch (failure) {
      if (generation === chatGeneration) {
        setError(failureText(failure));
      }
    } finally {
      if (generation === chatGeneration) {
        setBusy(false);
      }
    }
  };

  return { text, setText, error, busy, empty, uploading, send };
};

/**
 * The event handlers of the composer.
 *
 * @param {ReturnType<typeof useSend>} sending - The text and what sends
 * @param {ReturnType<typeof useAttachments>} attachments - The files
 * @param {ReturnType<typeof useCommandPicker>} picker - The suggestions
 * @param
 * {{ canAttach: boolean, inputRef?: { current: HTMLTextAreaElement | null } }}
 * view - Whether files are taken, and the text box
 * @returns {{
 * remove: (file: ChatFile) => void, edit: (file: ChatFile) => void,
 * onKeyDown: (event: KeyboardEvent) => void,
 * onPaste: (event: ClipboardEvent) => void,
 * onPicked: (event: Event) => void, onInput: (value: string) => void,
 * onSubmit: (event: Event) => void
 * }} Keyboard, clipboard, attachment and form handlers
 */
const handlersOf = (sending, attachments, picker, { canAttach, inputRef }) => ({
  /** @param {ChatFile} file - The chip to take off */
  remove: file => {
    attachments.remove(file);
    inputRef?.current?.focus();
  },
  /** @param {ChatFile} file - The snippet to insert at the caret */
  edit: file => {
    const box = inputRef?.current;
    if (box && file.snippet) {
      // setRangeText computes the end from the pre-normalized length.
      const inline = file.snippet.replaceAll(/\r\n?/g, '\n');
      box.setRangeText(inline, box.selectionEnd, box.selectionEnd, 'end');
      sending.setText(box.value);
      picker.reset();
      attachments.remove(file);
      queueMicrotask(() => box.focus());
    }
  },
  /** @param {KeyboardEvent} event - A key in the text box */
  onKeyDown: event => {
    if (picker.onKey(event)) {
      return;
    }

    const sends =
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.isComposing &&
      !coarsePointer();

    if (sends) {
      event.preventDefault();
      void sending.send();
    }
  },
  /** @param {ClipboardEvent} event - A paste */
  onPaste: event => {
    if (!canAttach || !event.clipboardData) {
      return;
    }
    const { files, snippet } = chatPaste(event.clipboardData);

    if (files.length > 0) {
      event.preventDefault();
      attachments.add(files, snippet);
    }
  },
  /** @param {Event} event - Files picked with Attach */
  onPicked: event => {
    const input = /** @type {HTMLInputElement} */ (event.currentTarget);
    attachments.add([...(input?.files ?? [])]);
    input.value = '';
  },
  /** @param {string} value - Message draft */
  onInput: value => {
    sending.setText(value);
    picker.reset();
  },
  /** @param {Event} event - The form's submit */
  onSubmit: event => {
    event.preventDefault();
    void sending.send();
  },
});

/**
 * The text box between Attach and Send.
 *
 * @param
 * {{ on: ReturnType<typeof composeHandlers>, sending: ReturnType<typeof useSend>, inputRef?: { current: HTMLTextAreaElement | null }, hintId: string, listId: string | null, active: number, canAttach: boolean }}
 * props - The handlers, the text, the text box's ref, the hint's id, the
 * open suggestion list's id with its highlighted option, and whether files
 * are taken
 * @returns {Markup} The row
 */
const InputRow = ({
  on,
  sending,
  inputRef,
  hintId,
  listId,
  active,
  canAttach,
}) => {
  const fileInput = useRef(/** @type {HTMLInputElement | null} */ (null));

  return html`<div class="chat-input">
    ${
      canAttach
        ? html`<${IconButton}
              bordered
              label="Attach files"
              onClick=${() => fileInput.current?.click()}
              icon="attach"
            />
            <input
              ref=${fileInput}
              type="file"
              multiple
              hidden
              onChange=${on.onPicked}
            />`
        : null
    }
    <${MarkdownField}
      plain
      label=${html`<span class="sr-only">Message</span>`}
      inputRef=${inputRef}
      rows=${1}
      value=${sending.text}
      placeholder="Message the orchestrator"
      onInput=${on.onInput}
      textarea=${{
        'aria-describedby': hintId,
        'aria-autocomplete': 'list',
        'aria-controls': listId ?? undefined,
        'aria-activedescendant': listId ? `${listId}-${active}` : undefined,
        onSelect: on.onSelect,
        onKeyDown: on.onKeyDown,
        onPaste: on.onPaste,
      }}
    />
    <${IconButton}
      type="submit"
      class="primary"
      bordered
      label="Send"
      disabled=${sending.busy || sending.uploading || sending.empty}
      icon="send"
    />
  </div>`;
};

/**
 * Route caret and keyboard events to both pickers.
 * @param {{sending:ReturnType<typeof useSend>,attachments:ReturnType<typeof useAttachments>,picker:ReturnType<typeof useCommandPicker>,references:ReturnType<typeof useReferencePicker>,canAttach:boolean,inputRef:{current:HTMLTextAreaElement|null}}} state - Composer state
 * @returns {{ onInput: (value: string) => void; onSelect: (event: { type: string; currentTarget: EventTarget | null }) => void; onKeyDown: (event: KeyboardEvent) => void; remove: (file: ChatFile) => void; edit: (file: ChatFile) => void; onPaste: (event: ClipboardEvent) => void; onPicked: (event: Event) => void; onSubmit: (event: Event) => void }} The base handlers, string and string.
 */
const composeHandlers = ({
  sending,
  attachments,
  picker,
  references,
  canAttach,
  inputRef,
}) => {
  const baseHandlers = handlersOf(sending, attachments, picker, {
    canAttach,
    inputRef,
  });
  return {
    ...baseHandlers,
    /** @param {string} value - Update the draft and caret. */
    onInput: (/** @type {string} */ value) => {
      baseHandlers.onInput(value);
      references.onCaret({
        type: 'input',
        currentTarget: inputRef.current,
      });
    },
    onSelect: references.onCaret,
    /** @param {KeyboardEvent} event - Dispatch active suggestions first. */
    onKeyDown: (/** @type {KeyboardEvent} */ event) => {
      if (!references.onKey(event)) {
        baseHandlers.onKeyDown(event);
      }
    },
  };
};

/**
 * Show the files attached to the current draft.
 * @param {{attachments:ReturnType<typeof useAttachments>,on:ReturnType<typeof handlersOf>,uploadSrc:(id:string)=>string}} props - Attachments and their actions
 * @returns {Markup} Markup for “Attached files”, or no content when hidden.
 */
const ComposerFiles = ({ attachments, on, uploadSrc }) => {
  return attachments.files.length > 0
    ? html`<ul class="chat-chips" aria-label="Attached files">
        ${attachments.files.map(file => html`<${FileChip} key=${file.key} file=${file} uploadSrc=${uploadSrc} onEdit=${() => on.edit(file)} onRemove=${() => on.remove(file)} />`)}
      </ul>`
    : null;
};

/**
 * Compose messages with reference suggestions and optional attachments.
 *
 * @param {ComposerProps} props - What sends and uploads, and the commands
 * @returns {Markup} The composer
 */
export const Composer = props => {
  const localRef = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  const {
    inputRef = localRef,
    uploadSrc = uploadUrl,
    canAttach = true,
  } = props;
  const [notice, setNotice] = useState('');
  const attachments = useAttachments(props, message =>
    setNotice(previous =>
      message && previous ? `${previous} ${message}` : message
    )
  );
  const sending = useSend(props, attachments);
  const picker = useCommandPicker(
    sending.text,
    props.commands ?? [],
    sending.setText
  );
  const references = useReferencePicker(
    sending.text,
    sending.setText,
    inputRef,
    { load: props.referenceSearch }
  );
  const on = composeHandlers({
    sending,
    attachments,
    picker,
    references,
    canAttach,
    inputRef,
  });
  const listId = usePrefixedId('chat-commands');
  const hintId = usePrefixedId('chat-hint');
  if (props.adderRef) {
    props.adderRef.current = canAttach ? attachments.add : null;
  }

  return html`<form class="chat-composer" onSubmit=${on.onSubmit}>
    ${sending.error ? html`<p class="chat-error" role="alert">${sending.error}</p>` : null}
    <${ComposerFiles}
      attachments=${attachments}
      on=${on}
      uploadSrc=${uploadSrc}
    />
    <${ComposerInput}
      state=${{ picker, references, on, sending, inputRef, hintId, listId, canAttach }}
    />
    <p class="sr-only" role="status">${notice}</p>
  </form>`;
};

/**
 * Present the matching suggestion list and announce the highlighted option.
 * @param {{state:{picker:ReturnType<typeof useCommandPicker>,references:ReturnType<typeof useReferencePicker>,on:ReturnType<typeof composeHandlers>,sending:ReturnType<typeof useSend>,inputRef:{current:HTMLTextAreaElement|null},hintId:string,listId:string,canAttach:boolean}}} props - Composer controls
 * @returns {Markup} Markup for the command list, or no content when hidden.
 */
const ComposerInput = ({
  state: {
    picker,
    references,
    on,
    sending,
    inputRef,
    hintId,
    listId,
    canAttach,
  },
}) => {
  const open = picker.matches.length > 0;
  const showingReferences = references.items.length > 0 && !open;
  return html`
    ${open ? html`<${CommandList} id=${listId} matches=${picker.matches} active=${picker.active} onPick=${picker.pick} />` : null}
    ${showingReferences ? html`<${ReferenceSuggestions} id=${listId} picker=${references} />` : null}
    <${InputRow}
      on=${on}
      sending=${sending}
      inputRef=${inputRef}
      hintId=${hintId}
      listId=${open || showingReferences ? listId : null}
      active=${showingReferences ? references.active : picker.active}
      canAttach=${canAttach}
    />
    <p class="chat-hint small muted" id=${hintId}>
      ${coarsePointer() ? '/ lists commands.' : 'Enter sends, Shift+Enter adds a line, / lists commands.'}
    </p>
    <p class="sr-only" aria-live="polite">
      ${showingReferences ? references.items[references.active]?.title : commandNotice(picker)}
    </p>
  `;
};
