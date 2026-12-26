import { useEffect } from 'preact/hooks';

import { pointerPressed } from './last-input.mjs';

const CONTROLS = 'a[href], button, input, select, textarea';
const ROWS = 'tr, li, [data-row], .card';

/**
 * @param {Element | null | undefined} target - A control
 * @returns {target is HTMLElement} Whether it can take focus now
 */
const canFocus = target =>
  target instanceof HTMLElement &&
  target.getClientRects().length > 0 &&
  !target.matches(':disabled,[aria-disabled=true]') &&
  !target.closest('[inert]');

/** @param {Element} row - A row or card
 * @returns {Element[]} Its controls in order */
const controlsIn = row => Array.from(row.querySelectorAll(CONTROLS));

/**
 * Where a control stands before a refresh moves or removes it: its place in
 * each row around it, and the rows beside those.
 *
 * @param {HTMLElement} control - The control
 * @returns {{ row: Element, place: number, beside: Element[] }[]} From the
 * innermost row out
 */
const placesOf = control => {
  const places = [];
  for (
    let row = control.closest(ROWS);
    row;
    row = row.parentElement?.closest(ROWS) ?? null
  ) {
    const siblings = Array.from(row.parentElement?.children ?? []);
    const index = siblings.indexOf(row);
    places.push({
      row,
      place: controlsIn(row).indexOf(control),
      beside: [
        ...siblings.slice(index + 1),
        ...siblings.slice(0, index).toReversed(),
      ],
    });
  }
  return places;
};

/**
 * Gives focus to a row itself, not to a button in it: a key that is still
 * held presses nothing there, so one press never acts on the next row too.
 *
 * @param {HTMLElement} row - The row or card
 */
const focusRow = row => {
  if (!row.hasAttribute('tabindex')) {
    row.setAttribute('tabindex', '-1');
  }
  row.focus({ preventScroll: true });
};

/**
 * What takes over from a control that is gone: the control at its place in
 * its own row, else that row. When the row is gone too, the next row, else
 * the one before, else the row around them. Never a control of another row.
 *
 * @param {ReturnType<typeof placesOf>} places - Where it was
 * @returns {Element | undefined} The control or the row
 */
const successor = places => {
  const [own] = places;
  if (own?.row.isConnected) {
    const controls = controlsIn(own.row);
    const found = [
      controls[own.place],
      ...controls.slice(0, Math.max(own.place, 0)).toReversed(),
      ...controls.slice(own.place + 1),
    ].find(canFocus);
    return found ?? own.row;
  }
  for (const { row, beside } of places) {
    const next = row.isConnected ? row : beside.find(canFocus);
    if (next) {
      return next;
    }
  }
  return undefined;
};

/**
 * Keeps the keyboard's place when a refresh moves, replaces or removes the
 * control or row that has focus: the browser would send it to the top of the
 * page. A press elsewhere and another window taking over do give focus up.
 *
 * @returns {void}
 */
export const useKeepFocus = () => {
  useEffect(() => {
    /** @param {FocusEvent} event - Focus leaving a control for nothing */
    const lost = event => {
      const control = /** @type {HTMLElement} */ (event.target);
      if (
        event.relatedTarget ||
        pointerPressed() ||
        !control.matches(`${CONTROLS}, ${ROWS}`)
      ) {
        return;
      }
      const places = placesOf(control);
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (!document.hasFocus() || (active && active !== document.body)) {
          return;
        }
        const next = control.isConnected ? control : successor(places);
        if (canFocus(next) && next.matches(CONTROLS)) {
          next.focus({ preventScroll: true });
        } else if (canFocus(next)) {
          focusRow(next);
        }
      });
    };
    document.addEventListener('focusout', lost);

    return () => document.removeEventListener('focusout', lost);
  }, []);
};

/**
 * A slow refresh must not take the cursor from a field the person moved to
 * meanwhile. Focus that stayed in the changed row has not moved.
 * @param {Element|null} [row] - Row or card being changed
 * @returns {()=>boolean} Whether another control has focus now
 */
export const focusMoved = row => {
  const start = document.activeElement;
  return () => {
    const now = document.activeElement;
    return Boolean(
      now && now !== document.body && now !== start && !row?.contains(now)
    );
  };
};

/**
 * Remember display order before a refresh removes the active row. Prefer
 * the next row with an available action, then work backwards at the end of
 * the list. The row gets focus, not its action.
 * @param {string} rows - Selector for keyed rows
 * @param {string} id - Row being changed
 * @param {string} action - Controls within each row
 * @param {HTMLElement|null} [heading] - Local heading for an embedded list
 * @returns {() => void} A callback that restores focus after the current row moves or disappears.
 */
export const afterRow = (rows, id, action, heading) => {
  const list = Array.from(document.querySelectorAll(rows));
  const index = list.findIndex(row => row.getAttribute('data-row') === id);
  const neighbors = [
    ...list.slice(index + 1),
    ...list.slice(0, index).toReversed(),
  ];
  const moved = focusMoved(list[index]);
  return () => {
    if (index < 0 || moved()) {
      return;
    }
    for (const row of neighbors) {
      if (
        canFocus(row) &&
        Array.from(row.querySelectorAll(action)).some(canFocus)
      ) {
        focusRow(row);
        return;
      }
    }
    (heading ?? document.getElementById('page-title'))?.focus({
      preventScroll: true,
    });
  };
};
