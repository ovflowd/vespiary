import { html } from '../../lib/html.mjs';
import { usePrefixedId } from '../../lib/use-prefixed-id.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The value of an input or select element from one of its events.
 *
 * @param {Event} event - An input or change event
 * @returns {string} The control's value
 */
export const valueOf = event =>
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
