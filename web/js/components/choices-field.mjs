import { html } from '../lib/html.mjs';
import { choiceName } from '../lib/setting-names.mjs';
import { CheckField } from './fields/check-field.mjs';
import { Fieldset } from './fields/fieldset.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { FieldProps } from './schema-fields.mjs' */

/**
 * A checkbox for each choice of a list setting. One that is not set holds them
 * all.
 *
 * @param {FieldProps} props - The field
 * @returns {Markup} The checkboxes
 */
export const ChoicesField = ({
  path,
  label,
  schema,
  value,
  onChange,
  hint,
}) => {
  const choices = /** @type {string[]} */ (schema.items.enum);
  const chosen = new Set(value ?? choices);
  /**
   * @param {string} choice - The box that changed
   * @param {boolean} on - Whether it is ticked now
   * @returns {void} No return value.
   */
  const change = (choice, on) =>
    onChange(choices.filter(item => (item === choice ? on : chosen.has(item))));

  return html`<${Fieldset} legend=${label}>
    ${choices.map(choice => html`<${CheckField} key=${choice} label=${choiceName(path, choice)} checked=${chosen.has(choice)} onChange=${(/** @type {boolean} */ on) => change(choice, on)} />`)}
    ${hint ? html`<div class="field"><span class="hint">${hint}</span></div>` : null}
  <//>`;
};
