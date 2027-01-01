import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import {
  addDays,
  addMonths,
  browserLocale,
  calendarWords,
  clampDate,
  firstDayOfWeek,
  isDate,
  localDate,
  monthWeeks,
  weekday,
} from '../lib/calendar.mjs';
import { html } from '../lib/html.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { IconButton } from './buttons/icon-button.mjs';

/** @import { Markup } from '../types.d.ts' */

/** @typedef {ReturnType<typeof calendarWords>} Words */

/**
 * Where a key in the grid goes, as the ARIA pattern for a date picker has it.
 * With Control, Alt or the system key a key is the browser's, as Alt and an
 * arrow goes back a page.
 *
 * @param {KeyboardEvent} event - The key
 * @param {string} iso - The day the keyboard is on
 * @param {number} firstDay - First day of the week
 * @returns {string | null} The day to move to, or null for another key
 */
const target = (event, iso, firstDay) => {
  const { key, shiftKey, ctrlKey, altKey, metaKey } = event;
  if (ctrlKey || altKey || metaKey) {
    return null;
  }
  switch (key) {
    case 'ArrowLeft':
      return addDays(iso, -1);
    case 'ArrowRight':
      return addDays(iso, 1);
    case 'ArrowUp':
      return addDays(iso, -7);
    case 'ArrowDown':
      return addDays(iso, 7);
    case 'Home':
      return addDays(iso, -weekday(iso, firstDay));
    case 'End':
      return addDays(iso, 6 - weekday(iso, firstDay));
    case 'PageUp':
      return addMonths(iso, shiftKey ? -12 : -1);
    case 'PageDown':
      return addMonths(iso, shiftKey ? 12 : 1);
    default:
      return null;
  }
};

/**
 * The month shown, between the buttons that change it. A button with nothing
 * allowed its way stays focusable: disabling it would drop the focus.
 *
 * @param {{ cursor: string, min?: string, max?: string, words: Words, titleId: string, move: (iso: string) => void }} props
 * - The day the keyboard is on, the allowed range, the words and how to move
 * @returns {Markup} The header
 */
const Header = ({ cursor, min, max, words, titleId, move }) => {
  const month = cursor.slice(0, 7);
  const atStart = isDate(min) && month <= min.slice(0, 7);
  const atEnd = isDate(max) && month >= max.slice(0, 7);
  /**
   * @param {string} label - The button's name
   * @param {string} icon - Its icon
   * @param {number} months - How far it goes
   * @returns {Markup} The button
   */
  const step = (label, icon, months) => {
    const blocked = months < 0 ? atStart : atEnd;
    return html`<${IconButton}
      label=${label}
      icon=${icon}
      consumeEscape=${false}
      aria-disabled=${blocked ? 'true' : undefined}
      onClick=${() => !blocked && move(clampDate(addMonths(cursor, months), min, max))}
    />`;
  };

  return html`<div class="date-picker-header">
    ${step('Previous year', 'first', -12)} ${step('Previous month', 'left', -1)}
    <div class="date-picker-title" id=${titleId} aria-live="polite">
      ${words.month(cursor)}
    </div>
    ${step('Next month', 'right', 1)} ${step('Next year', 'last', 12)}
  </div>`;
};

/**
 * One day of the month, whose press picks it and closes the calendar.
 *
 * @param {{ iso: string, cursor: string, today: string, out: boolean, words: Words, popover: string, onPick: (iso: string) => void }} props
 * - The day, where the keyboard and today are, whether it is out of range, the
 * words, the popover's id and the pick handler
 * @returns {Markup} The button
 */
const Day = ({ iso, cursor, today, out, words, popover, onPick }) =>
  html`<button
    type="button"
    class="date-picker-day"
    data-date=${iso}
    tabindex=${iso === cursor ? 0 : -1}
    autofocus=${iso === cursor}
    disabled=${out}
    aria-label=${words.full(iso)}
    aria-current=${iso === today ? 'date' : undefined}
    popovertarget=${popover}
    popovertargetaction="hide"
    onClick=${() => onPick(iso)}
  >
    ${words.number(iso)}
  </button>`;

/**
 * @param {string} locale - A language tag
 * @returns {{ firstDay: number, words: Words }} Its week and its words
 */
const localeOf = locale => {
  const firstDay = firstDayOfWeek(locale);
  return { firstDay, words: calendarWords(locale, firstDay) };
};

/**
 * The day the keyboard is on: where it was moved to, else the chosen day, else
 * today, always within the range. Closing the calendar forgets the move, so it
 * opens on the chosen day again. It is forgotten before the calendar closes:
 * the `toggle` event after it comes late, and not at all for one reopened
 * first.
 *
 * @param {{ value: string, min?: string, max?: string }} props - The chosen day
 * and the range
 * @returns {{
 * cursor: string,
 * grid: { current: HTMLTableElement | null },
 * move: (iso: string | null) => void,
 * follow: (iso: string) => void
 * }} The day, the grid, how to move, and how to move with the focus
 */
const useCursor = ({ value, min, max }) => {
  const [moved, move] = useState(/** @type {string | null} */ (null));
  const grid = useRef(/** @type {HTMLTableElement | null} */ (null));
  const focus = useRef(false);
  const cursor = clampDate(
    moved ?? (isDate(value) ? value : localDate()),
    min,
    max
  );

  useLayoutEffect(() => {
    if (focus.current) {
      focus.current = false;
      /** @type {HTMLElement | null | undefined} */ (
        grid.current?.querySelector(`[data-date="${cursor}"]`)
      )?.focus();
    }
  }, [cursor]);

  /** @param {string} iso - Where the keyboard goes */
  const follow = iso => {
    const next = clampDate(iso, min, max);
    if (next !== cursor) {
      focus.current = true;
      move(next);
    }
  };

  return { cursor, grid, move, follow };
};

/**
 * The grid of a month's days, which the keyboard walks.
 *
 * @param {{ cursor: string, value: string, min?: string, max?: string, words: Words, firstDay: number, titleId: string, grid: { current: HTMLTableElement | null }, move: (iso: string) => void, follow: (iso: string) => void, popover: string, onPick: (iso: string) => void }} props
 * - The day the keyboard is on, the chosen one, the range, the words and the
 * week's first day, the title's id, the grid's ref, how to move without and
 * with the focus, the popover's id and the pick handler
 * @returns {Markup} The grid and what the keys do in it
 */
const Month = ({
  cursor,
  value,
  min,
  max,
  words,
  firstDay,
  titleId,
  grid,
  move,
  follow,
  popover,
  onPick,
}) => {
  const keysId = `${titleId}-keys`;
  const today = localDate();
  /** @param {KeyboardEvent} event - A key on a day */
  const keydown = event => {
    const next = target(event, cursor, firstDay);
    if (next) {
      event.preventDefault();
      follow(next);
    }
  };
  /**
   * @param {string | null} iso - A day of the week shown, null outside the month
   * @returns {Markup} Its cell
   */
  const cell = iso =>
    html`<td
      key=${iso}
      aria-selected=${iso && iso === value ? 'true' : undefined}
    >
      ${iso && html`<${Day} ...${{ iso, cursor, today, words, popover, onPick }} out=${clampDate(iso, min, max) !== iso} />`}
    </td>`;

  return html`<table
      ref=${grid}
      role="grid"
      aria-labelledby=${titleId}
      aria-describedby=${keysId}
      onKeyDown=${keydown}
      onFocusIn=${(/** @type {any} */ event) => move(event.target.dataset.date)}
    >
      <thead>
        <tr>
          ${words.weekdays.map(
            ({ short, long }) =>
              html`<th scope="col" aria-label=${long}>${short}</th>`
          )}
        </tr>
      </thead>
      <tbody>
        ${monthWeeks(cursor, firstDay).map(
          week =>
            html`<tr>
              ${week.map(cell)}
            </tr>`
        )}
      </tbody>
    </table>
    <p class="sr-only" id=${keysId}>
      Arrow keys move by day and week, Page Up and Page Down by month, and with
      Shift by year.
    </p>`;
};

/**
 * A popover stays open when Tab takes the focus out of it, over whatever comes
 * next in the page, which the platform has no attribute to change. Going back
 * to the button that opened it does not count, as a press on it closes it. A
 * press on a part of the calendar that takes no focus keeps it inside, as the
 * popover itself can be focused: else it would go to the dialog around it.
 *
 * @param {FocusEvent} event - Focus leaving an element of the calendar
 */
const closeBehind = event => {
  const popover = /** @type {HTMLElement} */ (event.currentTarget);
  const next = /** @type {Element | null} */ (event.relatedTarget);
  if (
    next &&
    !popover.contains(next) &&
    next.getAttribute('popovertarget') !== popover.id
  ) {
    popover.hidePopover();
  }
};

/**
 * A month of days to pick one from, in a popover that a `popovertarget` button
 * opens. The platform opens it, moves the focus to the chosen day, closes it on
 * Escape, a press outside or a picked day, and hands the focus back. Script
 * closes it only when Tab leaves it.
 *
 * @param {{ id: string, value: string, min?: string, max?: string, locale?: string, onPick: (iso: string) => void }} props
 * - The popover's id, the chosen day or '', the range, the language for names
 * and the week's first day, and the pick handler
 * @returns {Markup} The popover
 */
export const DatePicker = ({
  id,
  value,
  min,
  max,
  locale = browserLocale(),
  onPick,
}) => {
  const titleId = usePrefixedId('month');
  const { firstDay, words } = localeOf(locale);
  const { cursor, grid, move, follow } = useCursor({ value, min, max });
  return html`<div
    id=${id}
    class="date-picker"
    popover="auto"
    role="dialog"
    aria-label="Choose date"
    tabindex="-1"
    onBeforeToggle=${(/** @type {ToggleEvent} */ event) => event.newState === 'closed' && move(null)}
    onFocusOut=${closeBehind}
  >
    <${Header} ...${{ cursor, min, max, words, titleId, move }} />
    <${Month}
      ...${{ cursor, value, min, max, words, firstDay, titleId, grid, move, follow, onPick }}
      popover=${id}
    />
    <button
      type="button"
      class="small date-picker-close"
      popovertarget=${id}
      popovertargetaction="hide"
    >
      Close
    </button>
  </div>`;
};
