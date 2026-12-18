import { html } from '../lib/html.mjs';
import { CopyButton } from './buttons.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * A block of text to copy as it is, lines and indentation kept: a config
 * snippet or a script. One-line values use `CopyValue`.
 *
 * @param {{ text: string, label?: string, caption?: string }} props - The
 * text, the copy button's label, and what the text is, for screen readers
 * @returns {Markup} The block with its copy button
 */
export const Snippet = ({ text, label = 'Copy', caption }) =>
  html`<figure class="snippet">
    ${caption ? html`<figcaption class="sr-only">${caption}</figcaption>` : null}
    <pre><code>${text}</code></pre>
    <${CopyButton} text=${text} label=${label} />
  </figure>`;
