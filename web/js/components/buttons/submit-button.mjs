import { html } from '../../lib/html.mjs';
import { Spinner } from '../ui/spinner.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The primary submit button of a form, with a spinner while it submits.
 *
 * @param
 * {{ busy: boolean, disabled?: boolean, icon?: Markup, children: Markup }}
 * props - Whether the form is submitting, whether it may submit, an icon shown
 * when idle, and the label
 * @returns {Markup} The button
 */
export const SubmitButton = ({ busy, disabled, icon, children }) =>
  html`<button
    type="submit"
    class="primary"
    disabled=${busy || disabled}
    aria-busy=${busy ? 'true' : undefined}
  >
    ${busy ? html`<${Spinner} />` : icon}${icon ? ' ' : null}${children}
  </button>`;
