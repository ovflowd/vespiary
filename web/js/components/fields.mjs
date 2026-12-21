import { useEffect, useRef, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { Icon } from './icons.mjs';
import { usePrefixedId } from './ui.mjs';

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
 * {{ label: Markup, hint?: Markup, error?: string | null, value: string, onChange: (value: string) => void, options: (string | { value: string, label: string })[], required?: boolean }}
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
            : html`<option value=${option.value}>${option.label}</option>`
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
            ? html`<button
                type="button"
                class="ghost icon small"
                aria-label="Clear the search"
                onClick=${clearAndFocus}
              >
                <${Icon} name="close" />
              </button>`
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
 * @typedef {object} ChipDraft
 * @property {string | null} value - The chip the typed text adds, or null
 * when it cannot be added yet
 * @property {string} [note] - What the text reads as, or what is missing
 */

/**
 * The chips of a ChipsField, each with a remove button.
 *
 * @param
 * {{ label: string, values: string[], onChange: (values: string[]) => void, describedBy?: string, display?: (value: string) => Markup, name?: (value: string) => string }}
 * props - List label, values, change handler, the id of a hint that
 * describes the list, and how a value shows and is named, when not as it is
 * @returns {Markup} The list, or nothing when empty
 */
const Chips = ({ label, values, onChange, describedBy, display, name }) => {
  if (values.length === 0) {
    return null;
  }

  return html`<ul
    class="chips"
    aria-label=${label}
    aria-describedby=${describedBy}
  >
    ${values.map(
      value =>
        html`<li class="chip">
          ${display ? display(value) : value}
          <button
            type="button"
            aria-label=${`Remove ${name ? name(value) : value}`}
            onClick=${() => onChange(values.filter(item => item !== value))}
          >
            <${Icon} name="close" />
          </button>
        </li>`
    )}
  </ul>`;
};

/**
 * Reads typed text as it is, trimmed.
 *
 * @param {string} draft - The input's text
 * @returns {ChipDraft} The chip it adds
 */
const asTyped = draft => ({ value: draft.trim() || null });

/**
 * Appends a parsed chip if it is new.
 *
 * @param {string[]} values - Current chips
 * @param {string | null} value - Candidate chip
 * @returns {string[]} Chips including the candidate, if present
 */
export const appendChip = (values, value) =>
  value && !values.includes(value) ? [...values, value] : values;

/** @typedef {[string, (draft: string) => void]} ChipDraftState */

/**
 * The input and Add button of a ChipsField. `parse` reads the typed text:
 * Add stays off until it gives a value, and its note shows under the input.
 *
 * @param
 * {{ id: string, values: string[], onChange: (values: string[]) => void, placeholder?: string, hintId?: string, parse?: (draft: string) => ChipDraft, suggestions?:string[], compact?:boolean, draftState?:ChipDraftState }}
 * props - The input's id, the values, change handler, placeholder, the id of
 * the field's hint, and how typed text reads
 * @returns {Markup} The row, and the note on the typed text
 */
const ChipsInput = ({
  id,
  values,
  onChange,
  placeholder,
  hintId,
  suggestions,
  compact,
  draftState,
  parse = asTyped,
}) => {
  const localDraft = useState('');
  const [draft, setDraft] = draftState ?? localDraft;
  const parsed = parse(draft);
  const noteId = parsed.note ? `${id}-note` : undefined;
  /** Adds the draft as a chip unless it cannot be added or is listed. */
  const add = () => {
    const { value } = parsed;
    const next = appendChip(values, value);
    if (next !== values) {
      onChange(next);
    }

    if (value || !draft.trim()) {
      setDraft('');
    }
  };
  /** @param {KeyboardEvent} event - Enter adds the draft */
  const onKeyDown = event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      add();
    }
  };

  return html`<div class=${compact ? 'chips-entry' : 'row'}>
      <input
        list=${suggestions ? `${id}-options` : undefined}
        id=${id}
        value=${draft}
        placeholder=${placeholder}
        aria-describedby=${[noteId, hintId].filter(Boolean).join(' ') || undefined}
        onInput=${(/** @type {Event} */ event) => setDraft(valueOf(event))}
        onKeyDown=${onKeyDown}
      />
      <button
        type="button"
        class="small"
        onClick=${add}
        disabled=${!parsed.value}
      >
        <${Icon} name="plus" />Add
      </button>
    </div>
    ${suggestions ? html`<datalist id=${`${id}-options`}>${suggestions.filter(v => !values.includes(v)).map(v => html`<option value=${v}></option>`)}</datalist>` : null}
    ${parsed.note ? html`<span class="hint" id=${noteId}>${parsed.note}</span>` : null}`;
};

/**
 * Editable list of short strings (labels, identities). With `canAdd` false
 * its values can only be removed: the list and the hint stay, the input goes.
 * `display`, `name` and `parse` show, name and read values that are not
 * plain text, such as phone numbers stored as digits.
 * A parent form can supply `draftState` to read the pending text on submit.
 *
 * @param
 * {{ label: string, values: string[], onChange: (values: string[]) => void, placeholder?: string, hint?: string, canAdd?: boolean, icon?: Markup, display?: (value: string) => Markup, name?: (value: string) => string, parse?: (draft: string) => ChipDraft, suggestions?:string[], compact?:boolean, draftState?:ChipDraftState }}
 * props - Label, values, change handler, placeholder, hint, whether values
 * can be added (true by default), an icon before the label, how a value
 * shows and is named, and how typed text reads
 * @returns {Markup} The field
 */
export const ChipsField = ({
  label,
  values,
  onChange,
  placeholder,
  hint,
  canAdd = true,
  icon,
  display,
  name,
  parse,
  suggestions,
  compact,
  draftState,
}) => {
  const id = usePrefixedId('chips');
  const hintId = hint ? `${id}-hint` : undefined;
  const text = icon
    ? html`<span class="with-icon">${icon}${label}</span>`
    : label;

  const controls = html`
    <${Chips}
      label=${label}
      values=${values}
      onChange=${onChange}
      describedBy=${canAdd ? undefined : hintId}
      display=${display}
      name=${name}
    />
    ${
      canAdd
        ? html`<${ChipsInput}
            id=${id}
            values=${values}
            onChange=${onChange}
            placeholder=${placeholder}
            hintId=${hintId}
            suggestions=${suggestions}
            compact=${compact}
            parse=${parse}
            draftState=${draftState}
          />`
        : null
    }
  `;
  return html`<div class="field">
    ${canAdd ? html`<label for=${id}>${text}</label>` : html`<span class="label">${text}</span>`}
    ${compact ? html`<div class="compact-chips">${controls}</div>` : controls}
    ${hint ? html`<span class="hint" id=${hintId}>${hint}</span>` : null}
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
  html`<div class="actions">${children}</div>`;
