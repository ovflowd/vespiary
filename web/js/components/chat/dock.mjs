import { useEffect } from 'preact/hooks';

import {
  chatDraft,
  chatGeneration,
  chatPreference,
  followChat,
  OPEN_KEY,
  resetChat,
  chatIdentity,
  chatOpen,
  coarsePointer,
  loadCommands,
  markChatRead,
  toggleChat,
} from '../../lib/chat.mjs';
import { requestDraft } from '../../lib/request-drafts.mjs';

/**
 * Toggle chat from the keyboard, remembering the focused control.
 * @param {KeyboardEvent} event - Any key press
 * @returns {void}
 */
export const chatShortcut = event => {
  const modifier = event.ctrlKey || event.metaKey;
  if (modifier && event.shiftKey && event.code === 'Period') {
    event.preventDefault();
    toggleFromOpener(event);
  }
};

/**
 * Closes the panel on Escape, unless something inside took the key or a
 * dialog opened from it, such as an image, has it.
 *
 * @param {KeyboardEvent} event - A key in the panel
 * @returns {void}
 */
const closeOnEscape = event => {
  const target = /** @type {Element | null} */ (event.target);

  if (
    event.key === 'Escape' &&
    !event.defaultPrevented &&
    !document.querySelector('.shell[data-nav="open"]') &&
    !target?.closest?.('dialog:not(.chat-sheet)')
  ) {
    event.preventDefault();
    toggleChat(false);
  }
};

/** @type {(() => void) | undefined} */
let stopSaving;

/** Keep a migrated draft recoverable on reload until sent or erased. */
const restoreMessage = () => {
  const legacy = requestDraft('compose');
  const saved = requestDraft('migrated-chat');
  if (!legacy.title && !legacy.text && !saved.text) {
    return;
  }
  stopSaving?.();
  chatDraft.value = [chatDraft.peek() || saved.text, legacy.title, legacy.text]
    .filter(Boolean)
    .join('\n\n');
  const generation = chatGeneration;
  // A send can finish after the dock closes. Follow the draft until
  // it clears, without erasing a previous session's draft on reset.
  stopSaving = chatDraft.subscribe(text => {
    if (generation === chatGeneration) {
      saved.setText(text);
    }
    if (!text || generation !== chatGeneration) {
      stopSaving?.();
      stopSaving = undefined;
    }
  });
  legacy.discard();
};

let focusRequested = false;

/** Open the dock even when it is already visible. */
export const openConversation = () => {
  focusRequested = !chatOpen.value;
  toggleChat(true);
  /** @type {HTMLTextAreaElement|null} */ (
    document.querySelector('#chat-dock textarea')
  )?.focus({ preventScroll: true });
};

let chatOpener = /** @type {HTMLElement | null} */ (null);

/**
 * Focuses the composer without disturbing the page scroll position.
 *
 * @param {boolean} open - Whether the panel is open
 * @param {{ current: HTMLTextAreaElement | null }} input - The text box
 * @returns {void}
 */
export const useOpenFocus = (open, input) => {
  useEffect(() => {
    if (!open) {
      return undefined;
    }

    restoreMessage();
    void loadCommands();
    const opener = chatOpener ?? document.activeElement;
    chatOpener = null;
    const frame = requestAnimationFrame(() => {
      if (focusRequested || !coarsePointer()) {
        focusRequested = false;
        input.current?.focus({ preventScroll: true });
      }
    });
    window.addEventListener('keydown', closeOnEscape);

    /** Marks the thread read when the page is shown again. */
    const onVisible = () => void markChatRead();

    document.addEventListener('visibilitychange', onVisible);

    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', closeOnEscape);
      if (opener instanceof HTMLElement) {
        // The tooltip wrapper changes when the button expands.
        const button = opener.matches('.chat-button')
          ? document.querySelector(
              opener.matches('.topbar-chat')
                ? '.topbar-chat'
                : '.sidebar .chat-button'
            )
          : opener;
        if (button instanceof HTMLElement) {
          button.focus({ preventScroll: true });
        }
      }
    };
  }, [open]);
};

/**
 * Remember the opener across tooltip remounts and modal focus changes.
 * @param {MouseEvent | KeyboardEvent} event - Button or shortcut
 * @returns {void}
 */
export const toggleFromOpener = event => {
  if (!chatOpen.value) {
    const opener =
      event.currentTarget === window
        ? document.activeElement
        : event.currentTarget;
    chatOpener = opener instanceof HTMLElement ? opener : null;
  }
  toggleChat();
};

/**
 * Follows the signed-in person's chat while they have one, and opens or
 * closes it with Ctrl+Shift+. (⌘⇧. on a Mac). Without one, the draft goes.
 *
 * @param {boolean} available - Whether they have a chat
 * @returns {void}
 */
export const useChat = available => {
  const identity = chatIdentity.value;
  useEffect(() => {
    if (!available) {
      resetChat();

      return undefined;
    }

    chatOpen.value = chatPreference(OPEN_KEY) === 'true';
    const stop = followChat();
    window.addEventListener('keydown', chatShortcut);

    return () => {
      stop();
      window.removeEventListener('keydown', chatShortcut);
    };
  }, [available, identity]);
};
