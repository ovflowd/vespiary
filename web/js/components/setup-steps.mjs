import { html } from '../lib/html.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Numbered instructions with room for a control or example under each step.
 *
 * @param {{ steps: { title: string, description: Markup, content: Markup }[] }} props - Steps in order
 * @returns {Markup} The setup guide
 */
export const SetupSteps = ({ steps }) =>
  html`<ol class="setup-steps small">
    ${steps.map(
      ({ title, description, content }, index) =>
        html`<li key=${title}>
          <span class="setup-rail-mark" aria-hidden="true">${index + 1}</span>
          <div>
            <strong>${title}</strong>
            <p class="muted">${description}</p>
            ${content}
          </div>
        </li>`
    )}
  </ol>`;
