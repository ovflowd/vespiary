export { ChipsField } from './chips-field.mjs';
export { Field } from './fields/field.mjs';
export { TextField } from './fields/text-field.mjs';
export { SelectField } from './fields/select-field.mjs';
export { SEARCH_DELAY_MS, SearchField } from './fields/search-field.mjs';
export { CheckField } from './fields/check-field.mjs';
export { Fieldset } from './fields/fieldset.mjs';
export { FormLock } from './fields/form-lock.mjs';
export { FormActions } from './fields/form-actions.mjs';

/** @import { Markup } from '../types.d.ts' */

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
