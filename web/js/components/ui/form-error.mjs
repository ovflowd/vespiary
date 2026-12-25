import { html } from '../../lib/html.mjs';
import { Notice } from '../notice.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The general error of a form.
 *
 * @param {{ message: Markup }} props - The error text
 * @returns {Markup} An alert, or nothing without an error
 */
export const FormError = ({ message }) =>
  message
    ? html`<${Notice} tone="danger" role="alert"><p>${message}</p><//>`
    : null;
