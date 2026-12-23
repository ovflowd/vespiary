import { html } from '../lib/html.mjs';

/** Show the exact contents without interpreting publisher markup.
 * @param {{files:Record<string,string>}} props - Files in the selected pin */
export const SkillFiles = ({ files }) =>
  html`${Object.entries(files).map(
    ([name, text]) =>
      html`<section key=${name}>
        <h3>${name}</h3>
        <pre>${text}</pre>
      </section>`
  )}`;
