import { html } from '../lib/html.mjs';

/** @import { Markup } from '../types.d.ts' */
/** Show the exact contents without interpreting publisher markup.
 * @param {{files:Record<string,string>}} props - Files in the selected pin
 * @returns {Markup} Markup for the skill files.
 */
export const SkillFiles = ({ files }) =>
  html`${Object.entries(files).map(
    ([name, text]) =>
      html`<section key=${name}>
        <h3>${name}</h3>
        <pre>${text}</pre>
      </section>`
  )}`;
