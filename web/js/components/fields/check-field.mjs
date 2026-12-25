import { html } from '../../lib/html.mjs';
import { usePrefixedId } from '../../lib/use-prefixed-id.mjs';

/** @import { Markup } from '../../types.d.ts' */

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
