import { html } from '../../lib/html.mjs';
import { Field, valueOf } from './field.mjs';

/** @import { Markup } from '../../types.d.ts' */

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
