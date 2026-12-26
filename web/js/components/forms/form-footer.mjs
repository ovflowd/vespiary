import { html } from '../../lib/html.mjs';
import { SubmitButton } from '../buttons/submit-button.mjs';
import { CancelButton } from '../dialog.mjs';
import { FormActions } from '../fields/form-actions.mjs';
import { FormError } from '../ui/form-error.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The end of a form: its general error, an optional cancel button and the
 * submit button. A step of a longer flow calls its cancel button Back.
 *
 * @param
 * {{ busy: boolean, disabled?: boolean, label: Markup, onCancel?: () => void, cancelLabel?: string, error: Markup }}
 * props - Whether it submits, the submit label, the cancel handler and its
 * button's text (`Cancel` by default), and the general error
 * @returns {Markup} The error and the action row
 */
export const FormFooter = ({
  busy,
  disabled,
  label,
  onCancel,
  cancelLabel = 'Cancel',
  error,
}) =>
  html`<${FormError} message=${error} />
    <${FormActions}>
      ${onCancel ? html`<${CancelButton} onCancel=${onCancel}>${cancelLabel}<//>` : null}
      <${SubmitButton} busy=${busy} disabled=${disabled}>${label}<//>
    <//>`;
