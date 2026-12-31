import { classes, html } from '../lib/html.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { HighlightedCode } from './markdown/code.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * A block of text to copy as it is, lines and indentation kept: a config
 * snippet or a script. One-line values use `CopyValue`.
 *
 * @param {{ text: string, label?: string, caption?: string, filename?: string, compact?: boolean, language?: string }} props - The
 * text, the copy button's label, and what the text is, for screen readers, or a visible filename
 * @returns {Markup} The block with its copy button
 */
export const Snippet = ({
  text,
  label = 'Copy',
  caption,
  filename,
  compact,
  language,
}) =>
  html`<figure class=${classes('snippet', filename && 'snippet-file')}>
    ${
      filename
        ? html`<figcaption class="muted small">
            ${filename}
            <${CopyButton} text=${text} label=${label} compact />
          </figcaption>`
        : null
    }
    ${!filename && caption ? html`<figcaption class="sr-only">${caption}</figcaption>` : null}
    <pre
      tabindex=${filename ? 0 : undefined}
    ><code>${language ? html`<${HighlightedCode} text=${text} language=${language} />` : text}</code></pre>
    ${filename ? null : html`<${CopyButton} text=${text} label=${label} compact=${compact} />`}
  </figure>`;
