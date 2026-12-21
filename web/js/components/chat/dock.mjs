import { useEffect, useState } from 'preact/hooks';

import {
  chatDraft,
  chatGeneration,
  chatPreference,
  followChat,
  OPEN_KEY,
  resetChat,
  chatIdentity,
  chatOpen,
  inboxOpen,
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
  if (
    modifier &&
    event.shiftKey &&
    event.code === 'Period' &&
    !event.defaultPrevented &&
    !document.querySelector('dialog[open]:not(.chat-sheet)')
  ) {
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
  if (!legacy.hasContent && !saved.hasContent) {
    return;
  }
  stopSaving?.();
  chatDraft.value = [
    saved.title,
    chatDraft.peek() || saved.text,
    legacy.title,
    legacy.text,
  ]
    .filter(Boolean)
    .join('\n\n');
  const generation = chatGeneration;
  // A send can finish after the dock closes. Follow the draft until
  // it clears, without erasing a previous session's draft on reset.
  stopSaving = chatDraft.subscribe(text => {
    if (generation === chatGeneration) {
      saved.setMessage(text);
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
      } else {
        input.current
          ?.closest('.chat-dock')
          ?.querySelector('button')
          ?.focus({ preventScroll: true });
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
      if (!inboxOpen.peek() && opener instanceof HTMLElement) {
        // The tooltip wrapper changes when the button expands.
        const button = opener.isConnected ? opener : dockButton('.chat-button');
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

/**
 * Whether the panel would be too narrow beside the page, so it opens as a
 * dialog instead.
 *
 * @returns {boolean} True below 760 px
 */
export const useNarrow = () => {
  const query = '(width < 760px)';
  const [narrow, setNarrow] = useState(
    () => typeof matchMedia === 'function' && matchMedia(query).matches
  );

  useEffect(() => {
    const list = matchMedia(query);
    /** Follows the window's width. */
    const change = () => setNarrow(list.matches);

    list.addEventListener('change', change);

    return () => list.removeEventListener('change', change);
  }, []);

  return narrow;
};

/**
 * Keeps the dock mounted through its exit transition, if motion is enabled.
 *
 * @param {boolean} open - Whether the panel is open
 * @param {boolean} narrow - Whether the dialog replaces the dock
 * @param {{ current: HTMLElement | null }} slot - The animated column
 * @returns {boolean} Whether the column still needs its contents
 */
export const useDockTransition = (open, narrow, slot) => {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    if (open || narrow) {
      setMounted(open && !narrow);
      return undefined;
    }

    // Keep the panel in place until the slot finishes shrinking.
    const transition = slot.current?.getAnimations()[0];
    if (!transition) {
      setMounted(false);
      return undefined;
    }
    /** Releases the hidden panel after the transition. */
    const finish = () => setMounted(false);
    transition.addEventListener('finish', finish);
    transition.addEventListener('cancel', finish);
    return () => {
      transition.removeEventListener('finish', finish);
      transition.removeEventListener('cancel', finish);
    };
  }, [open, narrow]);

  return mounted;
};

/** When switching by shortcut the prior panel's focused child is gone.
 * @param {string} selector - Toggle in the top bar and sidebar
 * @returns {HTMLElement|null} The current layout's opener */
export const dockButton = selector =>
  document.querySelector(
    `${matchMedia('(max-width: 900px)').matches ? '.topbar' : '.sidebar'} ${selector}`
  );
