import { useEffect } from 'preact/hooks';

import {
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

    void loadCommands();
    const opener = chatOpener ?? document.activeElement;
    chatOpener = null;
    const frame = requestAnimationFrame(() => {
      if (!coarsePointer()) {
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
