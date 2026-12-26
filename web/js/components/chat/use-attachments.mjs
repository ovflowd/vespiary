import { useState } from 'preact/hooks';

import { snippetLines } from '../../lib/chat-paste.mjs';
import {
  deleteChatUpload,
  failureText,
  uploadChatFile,
} from '../../lib/chat/messages.mjs';
import { chatGeneration } from '../../lib/chat/state.mjs';
import { plural } from '../../lib/format.mjs';

/** @import { ComposerProps } from './composer.mjs' */
/** @import {Signal} from '@preact/signals' */
/** @import {ChatFile} from '../../types.d.ts' */

let fileKey = 0;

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
export const useKept = (kept, initial) => {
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
 * @returns {{ files: ChatFile[], add: (picked: File[], snippet?: string) => void, remove: (file: ChatFile) => void, clearSent: (keys: Set<number>) => void }}
 * The chips and what changes them
 */
export const useAttachments = (props, announce) => {
  const upload = props.upload ?? uploadChatFile;
  const discard = props.discard ?? deleteChatUpload;
  const [files, setFiles] = useKept(props.files, props.initialFiles ?? []);

  /**
   * Updates by key because uploads can finish in a different order than they start.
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
   * @param {string} [snippet] - Original text for preview and editing
   * @returns {Promise<void>}
   */
  const uploadOne = async (file, snippet) => {
    const name = snippet
      ? `Pasted text, ${plural(snippetLines(snippet), 'line')}`
      : file.name;
    fileKey += 1;
    const key = fileKey;
    const generation = chatGeneration;
    const controller = new AbortController();

    setFiles(current => [
      ...current,
      { key, name, snippet, state: 'uploading', controller },
    ]);

    try {
      const stored = await upload(file, controller.signal);

      if (generation !== chatGeneration) {
        return;
      }
      if (controller.signal.aborted) {
        void discard(stored.id);
      } else {
        update(key, { state: 'ready', upload: stored });
        announce(`${name} attached.`);
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        const error = failureText(failure);

        update(key, { state: 'failed', error });
        announce(`${name} was not attached. ${error}`);
      }
    }
  };

  /**
   * Uploads files, each into a chip of its own.
   *
   * @param {File[]} picked - The files
   * @param {string} [snippet] - Text of a single pasted snippet
   * @returns {void}
   */
  const add = (picked, snippet) => {
    announce('');
    for (const file of picked) {
      void uploadOne(file, snippet);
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
   * @param {Set<number>} keys - Chips submitted with this request
   * @returns {void}
   */
  const clearSent = keys =>
    setFiles(current => current.filter(file => !keys.has(file.key)));

  return { files, add, remove, clearSent };
};
