import { useRef } from 'preact/hooks';

import {
  browserLocale,
  calendarWords,
  firstDayOfWeek,
  isDate,
} from '../../lib/calendar.mjs';
import { html } from '../../lib/html.mjs';
import { usePrefixedId } from '../../lib/use-prefixed-id.mjs';
import { IconButton } from '../buttons/icon-button.mjs';
import { DatePicker } from '../date-picker.mjs';
import { Field, valueOf } from './field.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { DateFieldProps, FieldWiring } from './types.d.ts' */

/**
 * @param {string | undefined} min - First day allowed, if any
 * @param {string | undefined} max - Last day allowed, if any
 * @param {(iso: string) => string} name - Writes a day
 * @returns {string | null} What to say about a day outside them
 */
const rangeText = (min, max, name) => {
  if (isDate(min) && isDate(max)) {
    return `Choose a day from ${name(min)} to ${name(max)}.`;
  }
  if (isDate(min)) {
    return `Choose ${name(min)} or a later day.`;
  }
  return isDate(max) ? `Choose ${name(max)} or an earlier day.` : null;
};

/**
 * Writes a picked day into the input as typing it would, so the input stays
 * the one holder of the value for the form and for every listener.
 *
 * @param {HTMLInputElement | null} input - The date input
 * @param {string} iso - The picked day
 */
const write = (input, iso) => {
  if (input) {
    input.value = iso;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
};

/**
 * What is wrong with the input, each said only while the style sheet shows it.
 * Always there, so a screen reader hears the words as they appear and reads
 * them as the input's description.
 *
 * @param {{ id: string, range: string | null }} props - Its id and what to say
 * about the range
 * @returns {Markup} The messages
 */
const Problems = ({ id, range }) =>
  html`<span class="date-field-problems" id=${id} aria-live="polite">
    <span class="error date-field-incomplete">Enter a full date.</span>
    ${range && html`<span class="error date-field-range">${range}</span>`}
  </span>`;

/**
 * The native input and the button that opens the calendar, side by side.
 *
 * @param {{ inputRef: { current: HTMLInputElement | null }, attributes: Record<string, unknown>, picker: string, label: string, locked?: boolean }} props
 * - The input's ref and attributes, the calendar's id, the button's name and
 * whether there is nothing to change
 * @returns {Markup} The row
 */
const Row = ({ inputRef, attributes, picker, label, locked }) =>
  html`<div class="date-field-row">
    <input ...${attributes} ref=${inputRef} type="date" />
    <${IconButton}
      bordered
      class="date-field-toggle"
      label=${label}
      icon="calendar"
      consumeEscape=${false}
      popovertarget=${picker}
      aria-haspopup="dialog"
      disabled=${locked}
    />
  </div>`;

/**
 * A date input in a Field, with a calendar of our own beside it. The native
 * input holds the value and validates it, takes typing and joins its form;
 * which of the messages under it shows is the style sheet's doing, from
 * `:user-invalid`.
 *
 * @param {DateFieldProps} props - Label, value as `YYYY-MM-DD`, change handler,
 * range, the language for names, and native attributes
 * @returns {Markup} The field
 */
export const DateField = ({
  label,
  hint,
  error,
  required,
  value,
  onInput,
  min,
  max,
  locale = browserLocale(),
  disabled,
  readonly,
  ...native
}) => {
  const id = usePrefixedId('date');
  const picker = `${id}-picker`;
  const problems = `${id}-problems`;
  const input = useRef(/** @type {HTMLInputElement | null} */ (null));
  const words = calendarWords(locale, firstDayOfWeek(locale));
  const range = rangeText(min, max, words.short);
  /**
   * @param {Event} event - An edit of the input
   * @returns {void}
   */
  const edit = event => onInput(valueOf(event));

  return html`<${Field}
    label=${label}
    hint=${hint}
    error=${error}
    required=${required}
  >
    ${(/** @type {FieldWiring} */ wiring) =>
      html`<div class="date-field">
        <${Row}
          inputRef=${input}
          attributes=${{
            ...native,
            ...wiring,
            'aria-describedby': [wiring['aria-describedby'], problems]
              .filter(Boolean)
              .join(' '),
            value,
            min,
            max,
            disabled,
            readonly,
            onInput: edit,
          }}
          picker=${picker}
          label=${isDate(value) ? `Change date, ${words.full(value)}` : 'Choose date'}
          locked=${disabled || readonly}
        />
        <${Problems} id=${problems} range=${range} />
        <${DatePicker}
          id=${picker}
          value=${value}
          min=${min}
          max=${max}
          locale=${locale}
          onPick=${(/** @type {string} */ iso) => write(input.current, iso)}
        />
      </div>`}
  <//>`;
};
