import { useContext, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { choiceName } from '../lib/setting-names.mjs';
import { mebibytes } from '../lib/settings-labels.mjs';
import { isSecretRef } from '../lib/settings.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { ChipsField } from './chips-field.mjs';
import { DraftFieldScope } from './draft-status.mjs';
import { FieldRow } from './field-row.mjs';
import { CheckField } from './fields/check-field.mjs';
import { SelectField } from './fields/select-field.mjs';
import { TextField } from './fields/text-field.mjs';
import { Icon } from './icons.mjs';
import { MarkdownField } from './markdown-field.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * @typedef {object} FieldProps
 * @property {string} path - Dotted settings path, e.g.
 * `swarm.maxConcurrentJobs`
 * @property {string} name - Last segment of the path
 * @property {Markup} label - The field's label
 * @property {Markup} [hint] - Explanation, if the label needs one
 * @property {any} schema - JSON Schema of the value, nullability unwrapped
 * @property {boolean} nullable - Whether the value may be null
 * @property {any} value - Current value
 * @property {(value: any) => void} onChange - Receives the new value
 */

/** Longest string still edited in a one-line input. */
const SHORT_TEXT = 500;

/** Keys whose string values are secrets. */
const SECRET_NAME = /apiKey|token|secret|password/i;

/**
 * What an emptied field stands for.
 *
 * @param {boolean} nullable - Whether the value may be null
 * @returns {null | undefined} Null when allowed, else undefined (the key is
 * dropped)
 */
const emptyValue = nullable => (nullable ? null : undefined);

/**
 * A field whose value has a dedicated editor.
 *
 * @param {{ label: Markup, managed: { label: string, href?: string } }} props
 * - The label and where it is edited
 * @returns {Markup} Where to edit the field
 */
export const ManagedField = ({ label, managed }) =>
  html`<p class="small">
    ${label}: set under
    ${managed.href ? html`<a href=${managed.href}>${managed.label}</a>` : managed.label}.
  </p>`;

/**
 * Adds a line to a list of settings: small, so it never looks like the save.
 *
 * @param {{ children: string, name?: string, disabled?: boolean, onClick: () => void }} props
 * - Text, a longer accessible name and what a click does
 * @returns {Markup} The button
 */
export const AddButton = ({ children, name, disabled, onClick }) =>
  html`<button
    type="button"
    class="small setting-add"
    aria-label=${name}
    disabled=${disabled}
    onClick=${onClick}
  >
    <${Icon} name="plus" />${children}
  </button>`;

/**
 * @param {FieldProps} props - Key/value settings with multiline values
 * @returns {Markup} Markup for “New entry”, or no content when hidden.
 */
export const RecordField = ({ label, value, onChange, hint }) => {
  const entry = useContext(DraftFieldScope);
  const items = /** @type {Record<string, string>} */ (value ?? {});
  const [local, setLocal] = useState('');
  const pending = entry ? (entry.form.pending[entry.path]?.text ?? '') : local;
  /**
   * @param {string} text - Unfinished KEY=value entry
   * @returns {void} No return value.
   */
  const edit = text =>
    entry ? entry.form.setPending(entry.path, text) : setLocal(text);
  const equals = pending.indexOf('=');
  const key = equals > 0 ? pending.slice(0, equals).trim() : '';
  /** Adds the new key while preserving every existing value. */
  const add = () => {
    onChange({ ...items, [key]: pending.slice(equals + 1) });
    edit('');
  };

  return html`<fieldset class="stack">
    <legend>${label}</legend>
    ${hint && html`<span class="hint">${hint}</span>`}
    ${Object.entries(items).map(
      ([name, text]) =>
        html`<div key=${name} class="setting-item">
          <${TextField}
            label=${name}
            value=${text}
            onInput=${(/** @type {string} */ next) => onChange({ ...items, [name]: next })}
            multiline
            rows=${Math.min(4, text.split('\n').length)}
            mono
          />
          <${IconButton}
            icon="trash"
            label=${`Remove ${name}`}
            onClick=${() => onChange(Object.fromEntries(Object.entries(items).filter(([item]) => item !== name)))}
          />
        </div>`
    )}
    <${FieldRow}>
      <${TextField}
        label="New entry"
        placeholder="KEY=value"
        value=${pending}
        onInput=${edit}
        error=${entry?.form.warn && pending ? 'You have an unfinished entry.' : null}
      />
      <${AddButton}
        name="Add entry"
        disabled=${!key || Object.hasOwn(items, key)}
        onClick=${add}
        >Add<//
      >
    <//>
  </fieldset>`;
};

/**
 * A checkbox for a boolean setting.
 *
 * @param {FieldProps} props - The field
 * @returns {Markup} The checkbox
 */
export const BooleanField = ({ label, value, onChange, hint }) =>
  html`<${CheckField}
    label=${label}
    checked=${Boolean(value)}
    onChange=${onChange}
    hint=${hint}
  />`;

/**
 * A select of the allowed values, with "None" for a nullable one.
 *
 * @param {FieldProps} props - The field
 * @returns {Markup} The select
 */
export const EnumField = ({
  label,
  schema,
  nullable,
  value,
  onChange,
  hint,
  path,
}) => {
  const options = [
    ...(nullable ? [{ value: '', label: 'None' }] : []),
    ...schema.enum.map((/** @type {string} */ item) => ({
      value: item,
      label: choiceName(path, item),
    })),
  ];

  return html`<${SelectField}
    label=${label}
    value=${value ?? ''}
    onChange=${(/** @type {string} */ next) => onChange(next === '' && nullable ? null : next)}
    options=${options}
    hint=${hint}
  />`;
};

/**
 * Chips for a list of strings or numbers.
 *
 * @param {FieldProps} props - The field
 * @returns {Markup} The chips field
 */
export const ListField = ({ label, schema, value, onChange, hint }) => {
  const numeric = schema.items.type !== 'string';
  /**
   * @param {string} text - Unfinished list value
   * @returns {{ value: null; note?: undefined } | { value: string; note?: undefined } | { value: null; note: string }} The parsed list item, or a validation note when the input cannot be added.
   */
  const parse = text => {
    const item = text.trim();
    if (!item) {
      return { value: null };
    }
    const number = Number(item);
    const valid =
      schema.items.type === 'integer'
        ? Number.isInteger(number)
        : Number.isFinite(number);
    return !numeric || valid
      ? { value: item }
      : { value: null, note: 'Enter a valid number.' };
  };
  /**
   * @param {string[]} next - The edited chips
   * @returns {void} No return value.
   */
  const update = next => onChange(numeric ? next.map(Number) : next);

  return html`<${ChipsField}
    label=${label}
    values=${(value ?? []).map(String)}
    onChange=${update}
    parse=${parse}
    hint=${hint}
  />`;
};

/**
 * A byte count, edited in MiB.
 *
 * @param {FieldProps} props - The field
 * @returns {Markup} A number input
 */
export const BytesField = ({ label, nullable, value, onChange, hint }) =>
  html`<${TextField}
    label=${`${label} (MiB)`}
    type="number"
    step="any"
    value=${mebibytes.show(value)}
    onInput=${(/** @type {string} */ next) => onChange(next === '' ? emptyValue(nullable) : mebibytes.parse(next))}
    hint=${hint}
  />`;

/**
 * A number input. It keeps what was typed while that is the same number, or
 * `1.0` would turn into `1` on the way to `1.05`.
 *
 * @param {FieldProps} props - The field
 * @returns {Markup} The input
 */
export const NumberField = ({
  label,
  nullable,
  value,
  onChange,
  hint,
  path,
}) => {
  const [typed, setTyped] = useState('');
  const stored = value === null || value === undefined ? '' : String(value);
  return html`<${TextField}
    label=${label}
    type="number"
    step=${path === 'executor.limits.cpuQuota' || path === 'executor.limits.cpuCores' ? '0.01' : undefined}
    value=${typed && Number(typed) === value ? typed : stored}
    onInput=${(/** @type {string} */ next) => {
      setTyped(next);
      onChange(next === '' ? emptyValue(nullable) : Number(next));
    }}
    hint=${hint}
  />`;
};

/**
 * A password input for a secret; a stored secret stays unless something is
 * typed.
 *
 * @param {FieldProps} props - The field
 * @returns {Markup} The input
 */
export const SecretField = ({ label, value, onChange, hint }) => {
  const stored = isSecretRef(value);
  /** @param {string} next - What was typed */
  const update = next => {
    if (next !== '') {
      onChange(next);
    } else {
      onChange(stored ? value : null);
    }
  };

  return html`<${TextField}
    label=${label}
    type="password"
    value=${stored ? '' : (value ?? '')}
    placeholder=${stored ? 'Saved. Leave empty to keep it.' : ''}
    onInput=${update}
    autocomplete="new-password"
    hint=${hint}
  />`;
};

/**
 * A text input, or a textarea for long strings.
 *
 * @param {FieldProps} props - The field
 * @returns {Markup} The input
 */
export const StringField = ({
  name,
  label,
  schema,
  nullable,
  value,
  onChange,
  hint,
}) => {
  const Control = name === 'promptAppend' ? MarkdownField : TextField;
  const long = (schema.maxLength ?? 0) > SHORT_TEXT;

  return html`<${Control}
    label=${label}
    value=${value ?? ''}
    onInput=${(/** @type {string} */ next) => onChange(next === '' && nullable ? null : next)}
    multiline=${long}
    rows=${long ? 6 : undefined}
    placeholder=${nullable ? 'None' : ''}
    hint=${hint}
  />`;
};

/**
 * A note for settings the form cannot edit. Their command is among the card's.
 *
 * @param {FieldProps} props - The field
 * @returns {Markup} Where to edit it
 */
export const UnsupportedField = ({ label, hint }) =>
  html`<p class="small muted">
    ${label}: only the command line changes this. The terminal button above
    lists the command. ${hint}
  </p>`;

/**
 * Whether a string setting is a secret, by its stored value or its name.
 *
 * @param {string} name - The key
 * @param {unknown} value - The value
 * @returns {boolean} True for secrets
 */
export const isSecretField = (name, value) =>
  isSecretRef(value) || SECRET_NAME.test(name);
