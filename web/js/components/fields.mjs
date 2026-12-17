import { useState } from 'preact/hooks';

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

/**
 * A checkbox with its label and hint.
 *
 * @param
 * {{ label: Markup, hint?: Markup, checked: boolean, onChange: (checked: boolean) => void }}
 * props - Label, hint, state and change handler
 * @returns {Markup} The field
 */
export const CheckField = ({ label, hint, checked, onChange }) => {
  const id = usePrefixedId('check');

  return html`<div class="field">
    <label class="check" for=${id}>
      <input
        id=${id}
        type="checkbox"
        checked=${checked}
        aria-describedby=${hint ? `${id}-hint` : undefined}
        onChange=${(/** @type {Event} */ event) => onChange(/** @type {HTMLInputElement} */ (event.currentTarget).checked)}
      />
      <span>${label}</span>
    </label>
    ${hint ? html`<span class="hint" id=${`${id}-hint`}>${hint}</span>` : null}
  </div>`;
};

/**
 * The chips of a ChipsField, each with a remove button.
 *
 * @param
 * {{ label: string, values: string[], onChange: (values: string[]) => void }}
 * props - List label, values and change handler
 * @returns {Markup} The list, or nothing when empty
 */
const Chips = ({ label, values, onChange }) => {
  if (values.length === 0) {
    return null;
  }

  return html`<ul class="chips" aria-label=${label}>
    ${values.map(
      value =>
        html`<li class="chip">
          ${value}
          <button
            type="button"
            aria-label=${`Remove ${value}`}
            onClick=${() => onChange(values.filter(item => item !== value))}
          >
            <${Icon} name="close" />
          </button>
        </li>`
    )}
  </ul>`;
};

/**
 * Editable list of short strings (labels, identities).
 *
 * @param
 * {{ label: string, values: string[], onChange: (values: string[]) => void, placeholder?: string, hint?: string }}
 * props - Label, values, change handler, placeholder and hint
 * @returns {Markup} The field
 */
export const ChipsField = ({ label, values, onChange, placeholder, hint }) => {
  const [draft, setDraft] = useState('');
  const id = usePrefixedId('chips');
  /** Adds the draft as a chip unless it is blank or already listed. */
  const add = () => {
    const value = draft.trim();
    if (value && !values.includes(value)) {
      onChange([...values, value]);
    }

    setDraft('');
  };
  /** @param {KeyboardEvent} event - Enter adds the draft */
  const onKeyDown = event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      add();
    }
  };

  return html`<div class="field">
    <label for=${id}>${label}</label>
    <${Chips} label=${label} values=${values} onChange=${onChange} />
    <div class="row">
      <input
        id=${id}
        value=${draft}
        placeholder=${placeholder}
        aria-describedby=${hint ? `${id}-hint` : undefined}
        onInput=${(/** @type {Event} */ event) => setDraft(valueOf(event))}
        onKeyDown=${onKeyDown}
      />
      <button
        type="button"
        class="small"
        onClick=${add}
        disabled=${!draft.trim()}
      >
        Add
      </button>
    </div>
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
 * The buttons that end a form or a dialog, right-aligned, the primary one
 * last.
 *
 * @param {{ children: Markup }} props - The buttons
 * @returns {Markup} The button row
 */
export const FormActions = ({ children }) =>
  html`<div class="actions">${children}</div>`;
