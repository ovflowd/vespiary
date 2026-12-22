import { useEffect, useRef, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { IconButton } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { usePrefixedId } from './ui.mjs';

export { ChipsField } from './chips-field.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The value of an input or select element from one of its events.
 *
 * @param {Event} event - An input or change event
 * @returns {string} The control's value
 */
const valueOf = event =>
  /** @type {HTMLInputElement} */ (event.currentTarget).value;

/**
 * Field wrapper: label, control, hint and error, wired with ids for assistive
 * tech.
 *
 * @param
 * {{ label: Markup, hint?: Markup, error?: string | null, children: (props: Record<string, any>) => Markup, required?: boolean }}
 * props - Label, hint, error, and a render function that gets the control's
 * wiring
 * @returns {Markup} The field
 */
export const Field = ({ label, hint, error, children, required }) => {
  const id = usePrefixedId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;

  return html`<div class="field">
    <label for=${id}
      >${label}${required ? html`<span aria-hidden="true"> *</span>` : null}</label
    >
    ${children({ id, 'aria-describedby': describedBy, 'aria-invalid': error ? 'true' : undefined, required })}
    ${hint ? html`<span class="hint" id=${hintId}>${hint}</span>` : null}
    ${error ? html`<span class="error" id=${errorId}>${error}</span>` : null}
  </div>`;
};

/**
 * @typedef {object} TextFieldProps
 * @property {Markup} label - Visible label
 * @property {Markup} [hint] - Help below the control
 * @property {string | null} [error] - Validation message
 * @property {string} value - Current text
 * @property {(value: string) => void} onInput - Receives every edit
 * @property {string} [type] - Input type, `text` by default
 * @property {string} [placeholder] - Placeholder text
 * @property {boolean} [required] - Marks the field as required
 * @property {boolean} [disabled] - Disables editing
 * @property {string} [autocomplete] - Autocomplete hint, `off` by default
 * @property {boolean} [multiline] - A textarea instead of an input
 * @property {number} [rows] - Rows of the textarea
 * @property {string} [inputmode] - Virtual keyboard hint
 * @property {boolean} [spellcheck] - Spell checking, on for textareas only by
 * default
 * @property {boolean} [mono] - Monospace text
 * @property {number} [min] - Smallest number
 * @property {number} [max] - Largest number
 * @property {string} [step] - Number step
 */

/**
 * A text input or textarea in a Field.
 *
 * @param {TextFieldProps} props - Label, value, change handler and input
 * options
 * @returns {Markup} The field
 */
export const TextField = props => {
  /** @param {Event} event - Every edit */
  const onInput = event => props.onInput(valueOf(event));
  const mono = props.mono ? 'mono' : undefined;

  return html`<${Field}
    label=${props.label}
    hint=${props.hint}
    error=${props.error}
    required=${props.required}
  >
    ${(/** @type {Record<string, any>} */ wiring) =>
      props.multiline
        ? html`<textarea
            ...${wiring}
            class=${mono}
            rows=${props.rows ?? 5}
            value=${props.value}
            disabled=${props.disabled}
            placeholder=${props.placeholder}
            spellcheck=${props.spellcheck ?? true}
            onInput=${onInput}
          ></textarea>`
        : html`<input
            ...${wiring}
            class=${mono}
            type=${props.type ?? 'text'}
            min=${props.min}
            max=${props.max}
            step=${props.step}
            value=${props.value}
            disabled=${props.disabled}
            placeholder=${props.placeholder}
            autocomplete=${props.autocomplete ?? 'off'}
            inputmode=${props.inputmode}
            spellcheck=${props.spellcheck ?? false}
            onInput=${onInput}
          />`}
  <//>`;
};

/**
 * A select in a Field.
 *
 * @param
 * {{ label: Markup, hint?: Markup, error?: string | null, value: string, onChange: (value: string) => void, options: (string | { value: string, label: string, disabled?: boolean })[], required?: boolean }}
 * props - Label, value, change handler and the options
 * @returns {Markup} The field
 */
export const SelectField = props =>
  html`<${Field}
    label=${props.label}
    hint=${props.hint}
    error=${props.error}
    required=${props.required}
  >
    ${(/** @type {Record<string, any>} */ wiring) =>
      html`<select
        ...${wiring}
        value=${props.value}
        onChange=${(/** @type {Event} */ event) => props.onChange(valueOf(event))}
      >
        ${props.options.map(option =>
          typeof option === 'string'
            ? html`<option value=${option}>${option}</option>`
            : html`<option value=${option.value} disabled=${option.disabled}>
                ${option.label}
              </option>`
        )}
      </select>`}
  <//>`;

/** Quiet time after the last keystroke before a SearchField applies. */
export const SEARCH_DELAY_MS = 300;

/**
 * @typedef {object} SearchFieldProps
 * @property {Markup} label - Visible label
 * @property {string} value - The search that applies, such as the one in the
 * URL
 * @property {(value: string) => void} onChange - Receives the trimmed text
 * once typing pauses, and at once when the clear button empties it
 * @property {string} [placeholder] - Placeholder text
 * @property {number} [delayMs] - The pause, `SEARCH_DELAY_MS` by default
 * @property {boolean} [showIcon] - Show a search icon
 * @property {number} [maxLength] - The longest text the input takes
 * @property {{ current: HTMLInputElement | null }} [inputRef] - Receives the
 * input, for focusing it from elsewhere
 */

/**
 * What a search input shows, applied once typing pauses. A `value` changed
 * from outside, such as by going back in the history, replaces what is typed.
 *
 * @param {string} value - The search that applies
 * @param {(value: string) => void} onChange - Applies a trimmed search
 * @param {number} delayMs - The pause
 * @returns {{ text: string, setText: (text: string) => void, clear: () => void }}
 * What is typed, its setter, and a clear that applies at once
 */
const useDebouncedSearch = (value, onChange, delayMs) => {
  const [text, setText] = useState(value);
  const applied = useRef(value);

  useEffect(() => {
    if (value !== applied.current) {
      applied.current = value;
      setText(value);
    }
  }, [value]);

  useEffect(() => {
    const next = text.trim();
    if (next === applied.current) {
      return undefined;
    }

    const timer = setTimeout(() => {
      applied.current = next;
      onChange(next);
    }, delayMs);

    return () => clearTimeout(timer);
  }, [text]);

  /** Empties the search and applies that at once. */
  const clear = () => {
    setText('');
    applied.current = '';
    onChange('');
  };

  return { text, setText, clear };
};

/**
 * A search input in a Field that applies as typing pauses, with a button that
 * clears it at once.
 *
 * @param {SearchFieldProps} props - Label, value, change handler, timing and
 * limits
 * @returns {Markup} The field
 */
export const SearchField = ({
  label,
  value,
  onChange,
  placeholder,
  showIcon,
  delayMs = SEARCH_DELAY_MS,
  maxLength,
  inputRef,
}) => {
  const { text, setText, clear } = useDebouncedSearch(value, onChange, delayMs);
  /** @type {{ current: HTMLInputElement | null }} */
  const ownInput = useRef(null);
  const input = inputRef ?? ownInput;
  /** Empties the field and hands focus back to it. */
  const clearAndFocus = () => {
    clear();
    input.current?.focus();
  };

  return html`<${Field} label=${label}>
    ${(/** @type {Record<string, any>} */ wiring) =>
      html`<div class="search-input">
        ${showIcon ? html`<${Icon} name="search" />` : null}
        <input
          ...${wiring}
          ref=${input}
          type="search"
          value=${text}
          placeholder=${placeholder}
          maxlength=${maxLength}
          autocomplete="off"
          spellcheck=${false}
          onInput=${(/** @type {Event} */ event) => setText(valueOf(event))}
        />
        ${
          text
            ? html`<${IconButton}
                label="Clear the search"
                onClick=${clearAndFocus}
                icon="close"
              />`
            : null
        }
      </div>`}
  <//>`;
};

/**
 * A checkbox with its label and hint. A disabled one says why in its hint.
 *
 * @param
 * {{ label: Markup, hint?: Markup, checked: boolean, onChange: (checked: boolean) => void, disabled?: boolean }}
 * props - Label, hint, state, change handler and whether it can be changed
 * @returns {Markup} The field
 */
export const CheckField = ({ label, hint, checked, onChange, disabled }) => {
  const id = usePrefixedId('check');

  return html`<div class="field">
    <label class="check" for=${id}>
      <input
        id=${id}
        type="checkbox"
        checked=${checked}
        disabled=${disabled}
        aria-describedby=${hint ? `${id}-hint` : undefined}
        onChange=${(/** @type {Event} */ event) => onChange(/** @type {HTMLInputElement} */ (event.currentTarget).checked)}
      />
      <span>${label}</span>
    </label>
    ${hint ? html`<span class="hint" id=${`${id}-hint`}>${hint}</span>` : null}
  </div>`;
};

/**
 * A group of related fields under a legend, `grid` laying them out in
 * columns.
 *
 * @param {{ legend: Markup, grid?: boolean, children: Markup }} props - The
 * group's name, whether its fields sit in a grid, and the fields
 * @returns {Markup} The fieldset
 */
export const Fieldset = ({ legend, grid, children }) =>
  html`<fieldset>
    <legend>${legend}</legend>
    ${grid ? html`<div class="form-grid">${children}</div>` : children}
  </fieldset>`;

/**
 * Locks the draft and its actions together while a save is pending.
 *
 * @param {{ busy: boolean, children: Markup }} props - Save state and controls
 * @returns {Markup} The form controls
 */
export const FormLock = ({ busy, children }) =>
  html`<fieldset
    class="form-lock"
    disabled=${busy}
    aria-busy=${busy || undefined}
  >
    ${children}
  </fieldset>`;

/**
 * The buttons that end a form or a dialog, right-aligned, the primary one
 * last.
 *
 * @param {{ children: Markup }} props - The buttons
 * @returns {Markup} The button row
 */
export const FormActions = ({ children }) =>
  html`<div class="actions control-row">${children}</div>`;
