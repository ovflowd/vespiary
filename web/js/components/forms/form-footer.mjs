import { html } from '../../lib/html.mjs';
import { SubmitButton } from '../buttons.mjs';
import { FormActions } from '../fields.mjs';
import { FormError } from '../ui.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The end of a form: its general error, an optional cancel button and the
 * submit button.
 *
 * @param
 * {{ busy: boolean, label: Markup, onCancel?: () => void, error: string | null }}
 * props - Whether it submits, the submit label, the cancel handler and the
 * general error
 * @returns {Markup} The error and the action row
 */
export const FormFooter = ({ busy, label, onCancel, error }) =>
  html`<${FormError} message=${error} />
    <${FormActions}>
      ${onCancel ? html`<button type="button" onClick=${onCancel}>Cancel</button>` : null}
      <${SubmitButton} busy=${busy}>${label}<//>
    <//>`;
