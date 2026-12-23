/** Keys that move focus, unlike those that press a button or type. */
const FOCUS_KEYS = new Set([
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
]);

/** What the person did last, for telling their focus from a script's. */
const last = { movesFocus: true, pressed: false };

/** @param {Event} event - The latest press or key, before any handler */
const follow = event => {
  const { type } = event;
  if (type === 'pointerdown' || type === 'keydown') {
    last.movesFocus =
      type === 'keydown' &&
      FOCUS_KEYS.has(/** @type {KeyboardEvent} */ (event).key);
  }
  last.pressed = type === 'pointerdown';
};

if (typeof window !== 'undefined') {
  for (const type of ['keydown', 'pointerdown', 'pointerup', 'pointercancel']) {
    window.addEventListener(type, follow, true);
  }
}

/**
 * Whether focus moves with the keyboard, not by a script after a press, as
 * when a dialog opens.
 *
 * @returns {boolean} True until something else is pressed
 */
export const focusByKeyboard = () => last.movesFocus;

/**
 * Whether the pointer is down, so that focus lost now was given up by a press
 * somewhere else.
 *
 * @returns {boolean} True between press and release
 */
export const pointerPressed = () => last.pressed;
