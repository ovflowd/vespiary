import { useEffect, useRef, useState } from 'preact/hooks';

import {
  coarsePointer,
  deleteChatUpload,
  fitHeight,
  matchCommands,
  rateLimitText,
  sentence,
  uploadChatFile,
} from '../../lib/chat.mjs';
import { bytes, plural } from '../../lib/format.mjs';
import { classes, html } from '../../lib/html.mjs';
import { Icon } from '../icons.mjs';
import { Spinner, usePrefixedId } from '../ui.mjs';
import { uploadUrl } from './message.mjs';

/** @import { Signal } from '@preact/signals' */
/** @import { ChatCommand, ChatFile, Markup } from '../../types.d.ts' */

/** @typedef {(file: File, abort?: AbortSignal) => Promise<NonNullable<ChatFile['upload']>>} Uploader */

let fileKey = 0;

/**
 * Why sending or uploading failed, in a sentence.
 *
 * @param {unknown} error - What it threw
 * @returns {string} The sentence
 */
const failureText = error =>
  rateLimitText(error) ??
  (sentence(/** @type {Error} */ (error)?.message ?? '') || 'Failed.');

/**
 * The files of the clipboard, a drop or the file picker.
 *
 * @param {DataTransfer | HTMLInputElement | null} source - Where they are
 * @returns {File[]} The files
 */
const filesOf = source => [...(source?.files ?? [])];

/**
 * What a chip says under the file's name.
 *
 * @param {ChatFile} file - The file
 * @returns {string} Its state
 */
const chipDetail = file => {
  switch (file.state) {
    case 'uploading':
      return 'Uploading…';
    case 'failed':
      return file.error ?? 'Failed.';
    default:
      return bytes(file.upload?.size ?? 0);
  }
};

/**
 * One attached file: its preview once uploaded, its name and state, and a
 * button that takes it off.
 *
 * @param
 * {{ file: ChatFile, onRemove: () => void, uploadSrc: (id: string) => string }}
 * props - The file, what removes it, and where uploads are served
 * @returns {Markup} The chip
 */
const FileChip = ({ file, onRemove, uploadSrc }) => {
  const image = file.state === 'ready' && file.upload?.kind === 'image';
  const icon = file.state === 'failed' ? 'alert' : 'attach';

  return html`<li
    class=${classes('chat-chip', file.state === 'failed' && 'failed')}
  >
    ${
      image
        ? html`<img src=${uploadSrc(file.upload?.id ?? '')} alt="" />`
        : html`<span class="chat-chip-icon">
            ${file.state === 'uploading' ? html`<${Spinner} />` : html`<${Icon} name=${icon} />`}
          </span>`
    }
    <span class="chat-chip-text">
      <span class="truncate">${file.name}</span>
      <span class="small muted">${chipDetail(file)}</span>
    </span>
    <button
      type="button"
      class="ghost icon small"
      aria-label=${`Remove ${file.name}`}
      onClick=${onRemove}
    >
      <${Icon} name="close" />
    </button>
  </li>`;
};

/**
 * The suggestions for a command being typed.
 *
 * @param
 * {{ id: string, matches: ChatCommand[], active: number, onPick: (command: ChatCommand) => void }}
 * props - The list's id, the matching commands, the highlighted one and what
 * picks one
 * @returns {Markup} The list box
 */
const CommandList = ({ id, matches, active, onPick }) =>
  html`<ul class="chat-commands" id=${id} role="listbox" aria-label="Commands">
    ${matches.map(
      (command, index) =>
        html`<li
          id=${`${id}-${index}`}
          role="option"
          aria-selected=${index === active}
          class=${classes(index === active && 'active')}
          onMouseDown=${(/** @type {MouseEvent} */ event) => {
            event.preventDefault();
            onPick(command);
          }}
        >
          <code>${command.usage}</code>
          <span class="muted small">${command.help}</span>
        </li>`
    )}
  </ul>`;

/**
 * State kept in a signal when one is given, so it outlives the composer (the
 * panel's draft), or in the component otherwise (the catalog).
 *
 * @template T
 * @param {Signal<T> | undefined} kept - The signal, if any
 * @param {T} initial - The value to start with without one
 * @returns {[T, (next: T | ((current: T) => T)) => void]} The value and its
 * setter
 */
const useKept = (kept, initial) => {
  const [local, setLocal] = useState(initial);

  if (!kept) {
    return [local, setLocal];
  }

  return [
    kept.value,
    next => {
      kept.value =
        typeof next === 'function'
          ? /** @type {(current: T) => T} */ (next)(kept.value)
          : next;
    },
  ];
};

/**
 * The attached files: each uploads at once and becomes a chip, which can be
 * taken off. A failed upload is announced.
 *
 * @param {ComposerProps} props - What uploads and discards, and the kept
 * files
 * @param {(text: string) => void} announce - Tells the screen reader
 * @returns {{ files: ChatFile[], add: (picked: File[]) => void, remove: (file: ChatFile) => void, clearSent: () => void }}
 * The chips and what changes them
 */
const useAttachments = (props, announce) => {
  const upload = props.upload ?? uploadChatFile;
  const discard = props.discard ?? deleteChatUpload;
  const [files, setFiles] = useKept(props.files, props.initialFiles ?? []);

  /**
   * Changes one chip.
   *
   * @param {number} key - Which
   * @param {Partial<ChatFile>} change - What changes
   * @returns {void}
   */
  const update = (key, change) =>
    setFiles(current =>
      current.map(file => (file.key === key ? { ...file, ...change } : file))
    );

  /**
   * Uploads one file into its chip.
   *
   * @param {File} file - The file
   * @returns {Promise<void>}
   */
  const uploadOne = async file => {
    fileKey += 1;
    const key = fileKey;
    const controller = new AbortController();

    setFiles(current => [
      ...current,
      { key, name: file.name, state: 'uploading', controller },
    ]);

    try {
      const stored = await upload(file, controller.signal);

      if (controller.signal.aborted) {
        void discard(stored.id);
      } else {
        update(key, { state: 'ready', upload: stored });
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        const error = failureText(failure);

        update(key, { state: 'failed', error });
        announce(`${file.name} was not attached. ${error}`);
      }
    }
  };

  /**
   * Uploads files, each into a chip of its own.
   *
   * @param {File[]} picked - The files
   * @returns {void}
   */
  const add = picked => {
    for (const file of picked) {
      void uploadOne(file);
    }
  };

  /**
   * Takes a chip off, stopping its upload or deleting what it uploaded.
   *
   * @param {ChatFile} file - The chip
   * @returns {void}
   */
  const remove = file => {
    file.controller?.abort();

    if (file.state === 'ready' && file.upload) {
      void discard(file.upload.id);
    }

    setFiles(current => current.filter(item => item.key !== file.key));
  };

  /**
   * Takes off the chips that were sent.
   *
   * @returns {void}
   */
  const clearSent = () =>
    setFiles(current => current.filter(file => file.state !== 'ready'));

  return { files, add, remove, clearSent };
};

/**
 * The command suggestions of the text box: open while the text is a slash
 * and the start of a command, moved with the arrow keys, taken with Enter or
 * Tab, closed with Escape.
 *
 * @param {string} text - The text box's text
 * @param {ChatCommand[]} commands - The commands
 * @param {(text: string) => void} setText - Sets the text
 * @returns {{ matches: ChatCommand[], active: number, pick: (command: ChatCommand) => void, onKey: (event: KeyboardEvent) => boolean, reset: () => void }}
 * The suggestions, and what handles a key (true when it took it)
 */
const useCommandPicker = (text, commands, setText) => {
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const matches = dismissed ? [] : matchCommands(text, commands);

  /** @param {ChatCommand} command - The command to put in the text box */
  const pick = command => {
    setText(`/${command.name} `);
    setActive(0);
  };

  /**
   * Handles a key while suggestions show.
   *
   * @param {KeyboardEvent} event - The key
   * @returns {boolean} True when it was the picker's
   */
  const onKey = event => {
    if (matches.length === 0) {
      return false;
    }

    const { key } = event;

    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const step = key === 'ArrowDown' ? 1 : -1;
      setActive((active + step + matches.length) % matches.length);
    } else if (key === 'Tab' || key === 'Enter') {
      pick(matches[active] ?? /** @type {ChatCommand} */ (matches[0]));
    } else if (key === 'Escape') {
      event.stopPropagation();
      setDismissed(true);
    } else {
      return false;
    }

    event.preventDefault();

    return true;
  };

  /**
   * Opens the suggestions again after typing.
   *
   * @returns {void}
   */
  const reset = () => {
    setDismissed(false);
    setActive(0);
  };

  return { matches, active, pick, onKey, reset };
};

/**
 * The highlighted command, for the screen reader: a text box cannot be a
 * combobox, so its active option is not read out by itself.
 *
 * @param {{ matches: ChatCommand[], active: number }} picker - The
 * suggestions
 * @returns {string} What to announce, empty while none show
 */
const commandNotice = ({ matches, active }) => {
  const command = matches[active];

  return command
    ? `${plural(matches.length, 'command')}. ${command.usage}: ${command.help}`
    : '';
};

/**
 * @typedef {object} ComposerProps
 * @property {(text: string, uploads: string[]) => Promise<void>} onSend -
 * Sends a message
 * @property {ChatCommand[]} [commands] - The commands for suggestions
 * @property {{ current: HTMLTextAreaElement | null }} [inputRef] - The text
 * box
 * @property {Uploader} [upload] - What uploads a file
 * @property {(id: string) => string} [uploadSrc] - Where uploads are served
 * @property {ChatFile[]} [initialFiles] - Chips to start with, for the catalog
 * @property {string} [initialText] - Text to start with, for the catalog
 * @property {string} [initialError] - An error to start with, for the catalog
 * @property {(id: string) => Promise<void>} [discard] - Deletes an upload
 * taken off
 * @property {boolean} [canAttach] - Whether the person may attach files
 * @property {{ current: ((files: File[]) => void) | null }} [adderRef] - Set
 * to what attaches files, for drops on the whole panel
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
  const [busy, setBusy] = useState(false);
  const uploading = attachments.files.some(file => file.state === 'uploading');
  const ready = attachments.files.filter(file => file.state === 'ready');
  const empty = !text.trim() && ready.length === 0;

  /**
   * Sends the text and the uploaded files.
   *
   * @returns {Promise<void>}
   */
  const send = async () => {
    if (empty || busy || uploading) {
      return;
    }

    setBusy(true);
    setError('');

    try {
      await props.onSend(
        text.trim(),
        ready.map(file => file.upload?.id ?? '')
      );
      setText('');
      attachments.clearSent();
    } catch (failure) {
      setError(failureText(failure));
    } finally {
      setBusy(false);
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
 * @returns {Record<string, (event: any) => void>} The handlers
 */
const handlersOf = (sending, attachments, picker, { canAttach, inputRef }) => ({
  /** @param {ChatFile} file - The chip to take off */
  remove: file => {
    attachments.remove(file);
    inputRef?.current?.focus();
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
    const pasted = filesOf(event.clipboardData);

    if (canAttach && pasted.length > 0) {
      event.preventDefault();
      attachments.add(pasted);
    }
  },
  /** @param {Event} event - Files picked with Attach */
  onPicked: event => {
    const input = /** @type {HTMLInputElement} */ (event.currentTarget);
    attachments.add(filesOf(input));
    input.value = '';
  },
  /** @param {Event} event - Typing */
  onInput: event => {
    const box = /** @type {HTMLTextAreaElement} */ (event.currentTarget);

    sending.setText(box.value);
    picker.reset();
    fitHeight(box);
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
 * {{ on: ReturnType<typeof handlersOf>, sending: ReturnType<typeof useSend>, inputRef?: { current: HTMLTextAreaElement | null }, hintId: string, listId: string | null, active: number, canAttach: boolean }}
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
        ? html`<button
              type="button"
              class="ghost icon"
              aria-label="Attach files"
              onClick=${() => fileInput.current?.click()}
            >
              <${Icon} name="attach" />
            </button>
            <input
              ref=${fileInput}
              type="file"
              multiple
              hidden
              onChange=${on.onPicked}
            />`
        : null
    }
    <textarea
      ref=${inputRef}
      rows="1"
      value=${sending.text}
      placeholder="Message the orchestrator"
      aria-label="Message"
      aria-describedby=${hintId}
      aria-autocomplete="list"
      aria-controls=${listId ?? undefined}
      aria-activedescendant=${listId ? `${listId}-${active}` : undefined}
      onInput=${on.onInput}
      onKeyDown=${on.onKeyDown}
      onPaste=${on.onPaste}
    ></textarea>
    <button
      type="submit"
      class="primary icon"
      aria-label="Send"
      disabled=${sending.busy || sending.uploading || sending.empty}
    >
      <${Icon} name="send" />
    </button>
  </div>`;
};

/**
 * Where the person writes: Enter sends, Shift+Enter starts a new line (on a
 * touch screen Enter does, and only Send sends), a leading slash suggests
 * commands, and owners and approvers attach files with Attach, a drop or a
 * paste. Each file uploads at once, as a chip.
 *
 * @param {ComposerProps} props - What sends and uploads, and the commands
 * @returns {Markup} The composer
 */
export const Composer = props => {
  const { inputRef, uploadSrc = uploadUrl, canAttach = true } = props;
  const [notice, setNotice] = useState('');
  const attachments = useAttachments(props, setNotice);
  const sending = useSend(props, attachments);
  const picker = useCommandPicker(
    sending.text,
    props.commands ?? [],
    sending.setText
  );
  const on = handlersOf(sending, attachments, picker, {
    canAttach,
    inputRef,
  });
  const listId = usePrefixedId('chat-commands');
  const hintId = usePrefixedId('chat-hint');
  const open = picker.matches.length > 0;

  if (props.adderRef) {
    props.adderRef.current = canAttach ? attachments.add : null;
  }

  useEffect(() => fitHeight(inputRef?.current), [sending.text]);

  return html`<form class="chat-composer" onSubmit=${on.onSubmit}>
    ${sending.error ? html`<p class="chat-error" role="alert">${sending.error}</p>` : null}
    ${
      attachments.files.length > 0
        ? html`<ul class="chat-chips" aria-label="Attached files">
            ${attachments.files.map(file => html`<${FileChip} key=${file.key} file=${file} uploadSrc=${uploadSrc} onRemove=${() => on.remove(file)} />`)}
          </ul>`
        : null
    }
    ${open ? html`<${CommandList} id=${listId} matches=${picker.matches} active=${picker.active} onPick=${picker.pick} />` : null}
    <${InputRow}
      on=${on}
      sending=${sending}
      inputRef=${inputRef}
      hintId=${hintId}
      listId=${open ? listId : null}
      active=${picker.active}
      canAttach=${canAttach}
    />
    <p class="chat-hint small muted" id=${hintId}>
      ${coarsePointer() ? '/ lists commands.' : 'Enter sends, Shift+Enter adds a line, / lists commands.'}
    </p>
    <p class="sr-only" role="status">${notice}</p>
    <p class="sr-only" aria-live="polite">${commandNotice(picker)}</p>
  </form>`;
};
