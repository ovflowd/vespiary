import { classes, html } from '../../lib/html.mjs';
import { Field, valueOf } from './field.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { FieldWiring, TextFieldProps } from './types.d.ts' */

/**
 * A text input or textarea in a Field.
 * @param {TextFieldProps} props - Label, value, change handler and native attributes
 * @returns {Markup} The field
 */
export const TextField = ({
  label,
  hint,
  error,
  required,
  onInput,
  multiline,
  rows,
  mono,
  type,
  min,
  max,
  step,
  autocomplete,
  inputmode,
  spellcheck,
  class: extra,
  ...native
}) => {
  /**
   * @param {Event} event - Every edit
   * @returns {void} No return value.
   */
  const edit = event => onInput(valueOf(event));
  const names = classes(mono && 'mono', extra) || undefined;

  return html`<${Field}
    label=${label}
    hint=${hint}
    error=${error}
    required=${required}
  >
    ${(/** @type {FieldWiring} */ wiring) =>
      multiline
        ? html`<textarea
            ...${native}
            ...${wiring}
            class=${names}
            rows=${rows ?? 5}
            spellcheck=${spellcheck ?? true}
            onInput=${edit}
          ></textarea>`
        : html`<input
            ...${native}
            ...${wiring}
            class=${names}
            type=${type ?? 'text'}
            min=${min}
            max=${max}
            step=${step}
            autocomplete=${autocomplete ?? 'off'}
            inputmode=${inputmode}
            spellcheck=${spellcheck ?? false}
            onInput=${edit}
          />`}
  <//>`;
};
