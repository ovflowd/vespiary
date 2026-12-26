import { html } from '../../lib/html.mjs';
import { Field, valueOf } from './field.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { FieldWiring, SelectFieldProps } from './types.d.ts' */

/**
 * A select in a Field.
 *
 * @param {SelectFieldProps} props - Label, options, change handler and native attributes
 * @returns {Markup} The field
 */
export const SelectField = ({
  label,
  hint,
  error,
  required,
  value,
  onChange,
  options,
  ...native
}) =>
  html`<${Field}
    label=${label}
    hint=${hint}
    error=${error}
    required=${required}
  >
    ${(/** @type {FieldWiring} */ wiring) =>
      html`<select
        ...${native}
        ...${wiring}
        value=${value}
        onChange=${(/** @type {Event} */ event) => onChange(valueOf(event))}
      >
        ${options.map(option =>
          typeof option === 'string'
            ? html`<option value=${option}>${option}</option>`
            : html`<option value=${option.value} disabled=${option.disabled}>
                ${option.label}
              </option>`
        )}
      </select>`}
  <//>`;
