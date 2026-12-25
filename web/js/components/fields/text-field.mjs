import { html } from '../../lib/html.mjs';
import { Field, valueOf } from './field.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A text input or textarea in a Field.
 *
 * @param {import('../fields.mjs').TextFieldProps} props - Label, value, change handler and input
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
