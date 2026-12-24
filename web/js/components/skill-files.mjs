import { html } from '../lib/html.mjs';
import { visibleText } from '../lib/visible-text.mjs';
import { CodeBlock } from './markdown/code.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * One of a skill's files: its source, never rendered, as that hides text an
 * agent reads, with a mark for each character that would not show. Long lines
 * wrap, so none runs out of sight.
 *
 * @param {{ path: string, text: string, tools?: boolean }} props - The file, and
 * whether buttons to wrap and copy it show
 * @returns {Markup} Its name over its text
 */
export const SkillFile = ({ path, text, tools = false }) => {
  const shown = visibleText(text);

  return html`<section class="skill-file markdown">
    <h3>${path}</h3>
    ${shown.includes('\ufffd') ? html`<p class="muted">� stands for a character that does not show.</p>` : null}
    ${
      text === ''
        ? html`<p class="muted">This file is empty.</p>`
        : html`<${CodeBlock}
            text=${shown}
            language=${/\.(\w+)$/.exec(path)?.[1]}
            tools=${tools}
            wrap
          />`
    }
  </section>`;
};

/**
 * Every file of a skill to its end, for whoever decides about the skill: no
 * file waits for a click, and no text for a scroll inside a box.
 *
 * @param {{ files: Record<string, string> }} props - Text by path
 * @returns {Markup} The files
 */
export const SkillFiles = ({ files }) =>
  html`${Object.entries(files).map(
    ([path, text]) =>
      html`<${SkillFile} key=${path} path=${path} text=${text} />`
  )}`;
