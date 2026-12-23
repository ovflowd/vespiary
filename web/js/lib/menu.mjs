import { createContext } from 'preact';

/** Whether a button is an entry of a menu, where it shows its words. */
export const InMenu = createContext(false);

/**
 * Moves along a menu's entries with the arrow keys, Home and End.
 *
 * @param {KeyboardEvent} event - A key on the menu or its button
 * @param {HTMLElement | null} panel - The menu
 * @returns {void}
 */
export const alongMenu = (event, panel) => {
  const entries = Array.from(
    /** @type {NodeListOf<HTMLElement>} */ (
      panel?.querySelectorAll('button:enabled, a[href]') ?? []
    )
  ).filter(entry => entry.getClientRects().length > 0);
  const index = entries.indexOf(
    /** @type {HTMLElement} */ (document.activeElement)
  );
  const last = entries.length - 1;
  const next = new Map([
    ['ArrowDown', index < last ? index + 1 : 0],
    ['ArrowUp', index > 0 ? index - 1 : last],
    ['Home', 0],
    ['End', last],
  ]).get(event.key);
  if (next !== undefined && entries[next]) {
    event.preventDefault();
    entries[next].focus();
  }
};

/** @param {MouseEvent} event - A click in a menu
 * @returns {boolean} Whether it picked an entry, which closes the menu */
export const picksEntry = event => {
  const entry = /** @type {Element} */ (event.target).closest('button, a');
  return Boolean(
    entry &&
    // A picker opens beside its entry, which has to stay for it.
    !(entry.ariaExpanded && entry.ariaHasPopup) &&
    // A real click can redraw the entry as busy before it gets here.
    (entry.getAttribute('aria-disabled') !== 'true' ||
      entry.getAttribute('aria-busy') === 'true')
  );
};
