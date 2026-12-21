import { useContext, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { mebibytes } from '../lib/settings-labels.mjs';
import { isSecretRef } from '../lib/settings.mjs';
import { DraftFieldScope } from './draft-status.mjs';
import { CheckField, ChipsField, SelectField, TextField } from './fields.mjs';
import { MarkdownField } from './markdown-field.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * @typedef {object} FieldProps
 * @property {string} path - Dotted settings path, e.g.
 * `swarm.maxConcurrentJobs`
 * @property {string} name - Last segment of the path
 * @property {Markup} label - The field's label
 * @property {Markup} hint - Explanation and the path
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
    ${label}: managed in
    ${managed.href ? html`<a href=${managed.href}>${managed.label}</a>` : managed.label}.
  </p>`;

/** @param {FieldProps} props - Key/value settings with multiline values */
export const RecordField = ({ label, value, onChange, hint }) => {
  const entry = useContext(DraftFieldScope);
  const items = /** @type {Record<string, string>} */ (value ?? {});
  const [local, setLocal] = useState('');
  const pending = entry ? (entry.form.pending[entry.path]?.text ?? '') : local;
  /** @param {string} text - Unfinished KEY=value entry */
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
        html`<div key=${name} class="stack">
          <${TextField}
            label=${name}
            value=${text}
            onInput=${(/** @type {string} */ next) => onChange({ ...items, [name]: next })}
            multiline
            rows=${2}
            mono
          />
          <button
            type="button"
            onClick=${() => onChange(Object.fromEntries(Object.entries(items).filter(([item]) => item !== name)))}
          >
            Remove ${name}
          </button>
        </div>`
    )}
    <${TextField}
      label="New entry"
      placeholder="KEY=value"
      value=${pending}
      onInput=${edit}
      error=${entry?.form.warn && pending ? 'You have an unfinished entry.' : null}
    />
    <button
      type="button"
      disabled=${!key || Object.hasOwn(items, key)}
      onClick=${add}
    >
      Add entry
    </button>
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
 * A select of the allowed values, with "(none)" for a nullable one.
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
}) => {
  const options = [
    ...(nullable ? [{ value: '', label: '(none)' }] : []),
    ...schema.enum.map((/** @type {string} */ item) => ({
      value: item,
      label: item,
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
  /** @param {string} text - Unfinished list value */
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
  /** @param {string[]} next - The edited chips */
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
 * A number input.
 *
 * @param {FieldProps} props - The field
 * @returns {Markup} The input
 */
export const NumberField = ({ label, nullable, value, onChange, hint }) =>
  html`<${TextField}
    label=${label}
    type="number"
    value=${value === null || value === undefined ? '' : String(value)}
    onInput=${(/** @type {string} */ next) => onChange(next === '' ? emptyValue(nullable) : Number(next))}
    hint=${hint}
  />`;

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
    placeholder=${stored ? 'stored (leave empty to keep)' : ''}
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
    placeholder=${nullable ? '(none)' : ''}
    hint=${hint}
  />`;
};

/**
 * A note for settings the form cannot edit.
 *
 * @param {FieldProps} props - The field
 * @returns {Markup} The CLI command that edits it
 */
export const UnsupportedField = ({ label, path }) =>
  html`<p class="small muted">
    ${label}: edit with <code>vespiary config set ${path} …</code>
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
