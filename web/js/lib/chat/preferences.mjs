import { authState } from '../session.mjs';
import { readPreference, writePreference } from '../storage.mjs';
import { chatIdentity, chatOpen, inboxOpen, resetChat } from './state.mjs';

/** Where the panel's width is kept between visits. */
export const WIDTH_KEY = 'vespiary.chat.width';

/** The panel's narrowest and default widths, in pixels. */
export const MIN_WIDTH = 320;
export const DEFAULT_WIDTH = 448;

/** The share of the window the panel may take at most. */
const MAX_SHARE = 0.6;

export const OPEN_KEY = 'vespiary.chat.open';

/** The conversation shown last, which a reload opens again. */
export const CONVERSATION_KEY = 'vespiary.chat.conversation';

/**
 * The panel's width, kept inside its bounds for the window.
 *
 * @param {number} width - The wanted width
 * @param {number} windowWidth - The window's width
 * @returns {number} The width to use
 */
export const clampWidth = (width, windowWidth) =>
  Math.round(
    Math.min(
      Math.max(width, MIN_WIDTH),
      Math.max(MIN_WIDTH, windowWidth * MAX_SHARE)
    )
  );

/**
 * Whether the screen is touched rather than pointed at: no focus on open, so
 * the keyboard does not cover the thread, and Enter adds a line.
 *
 * @returns {boolean} True on a touch screen
 */
export const coarsePointer = () =>
  typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

/**
 * The shortcut that opens the chat, as this computer's keyboard says it.
 *
 * @param {string} [platform] - The platform, `navigator`'s by default
 * @returns {string} The shortcut
 */
export const shortcutLabel = (
  platform = typeof navigator === 'undefined' ? '' : navigator.platform
) => (/mac|iphone|ipad/i.test(platform) ? '⌘⇧.' : 'Ctrl+Shift+.');

let preferenceOwner = /** @type {string | undefined} */ (undefined);

chatIdentity.subscribe(() => {
  resetChat();
  if (typeof window !== 'undefined') {
    for (const key of [OPEN_KEY, WIDTH_KEY, CONVERSATION_KEY]) {
      writePreference(key, null);
      if (preferenceOwner) {
        writePreference(`${key}.${preferenceOwner}`, null);
      }
    }
  }
  preferenceOwner = authState.peek()?.user?.person?.id;
});

/**
 * Read a panel preference for the current person.
 * @param {string} key - Preference name
 * @returns {string | null} Saved value
 */
export const chatPreference = key =>
  preferenceOwner ? readPreference(`${key}.${preferenceOwner}`) : null;

/**
 * Save a panel preference for the current person.
 * @param {string} key - Preference name
 * @param {string} value - New value
 * @returns {void}
 */
export const saveChatPreference = (key, value) => {
  if (preferenceOwner) {
    writePreference(`${key}.${preferenceOwner}`, value);
  }
};

/**
 * Opens or closes the panel.
 *
 * @param {boolean} [open] - Open or close; toggles without
 * @returns {void}
 */
export const toggleChat = (open = !chatOpen.value) => {
  chatOpen.value = open;
  saveChatPreference(OPEN_KEY, String(open));
  if (open) {
    inboxOpen.value = false;
  }
};
