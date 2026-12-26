import { html } from '../../lib/html.mjs';
import { FormLock } from '../fields/form-lock.mjs';

/** @import { Markup, Submission } from '../../types.d.ts' */

/**
 * Freezes a form's controls, including Cancel or Back, until its save settles.
 *
 * @param {{ submission: Submission, class?: string, children: Markup }} props
 * - Submit state, the form's layout classes and its contents
 * @returns {Markup} The form
 */
export const SubmitForm = ({ submission, class: layout = 'form', children }) =>
  html`<form
    class=${layout}
    onSubmit=${submission.onSubmit}
    aria-busy=${submission.busy}
  >
    <${FormLock} busy=${submission.busy}>${children}<//>
  </form>`;
