import { html } from '../../lib/html.mjs';
import { Spinner } from '../ui/spinner.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { SubmitButtonProps } from './types.d.ts' */

/**
 * The primary submit button of a form, with a spinner while it submits.
 *
 * @param {SubmitButtonProps} props - Submit state and native button attributes
 * @returns {Markup} The button
 */
export const SubmitButton = ({ busy, disabled, icon, children, ...button }) =>
  html`<button
    ...${button}
    type="submit"
    class="primary"
    disabled=${busy || disabled}
    aria-busy=${busy ? 'true' : undefined}
  >
    ${busy ? html`<${Spinner} />` : icon}${icon ? ' ' : null}${children}
  </button>`;
