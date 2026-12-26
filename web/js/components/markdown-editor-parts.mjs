import { html } from '../lib/html.mjs';
import { Icon } from './icons.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { MarkdownFieldProps } from './markdown-field.mjs' */
/** @import { VNode } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

const GUIDE =
  'https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax';
const HELP =
  "Opens GitHub's Markdown guide in a new tab; Vespiary supports GitHub Flavored Markdown and Mermaid diagrams. GitHub Flavored Markdown spec: https://github.github.com/gfm/";

/**
 * Keep the draft open when following the formatting guide.
 * @returns {VNode<{children: VNode<{href: string, target: string, rel: string}>}>} The guide link wrapped in a tooltip.
 */
export const MarkdownHelpLink = () =>
  html`<${Tooltip} content=${HELP} toggleOnClick=${false}>
    <a class="md-help" href=${GUIDE} target="_blank" rel="noopener noreferrer"
      >Markdown help <${Icon} name="external"
    /></a>
  <//>`;

/**
 * @param {Pick<MarkdownFieldProps, 'value'|'limit'>} props - Document and optional character limit
 * @returns {Markup} Markup for the markdown help link.
 */
export const EditorFooter = ({ value, limit }) => {
  const count = limit ? `${value.length} / ${limit}` : value.length;
  const estimate = value
    ? ` · up to ${new TextEncoder().encode(value).length} tokens`
    : '';
  return html`<div class="md-editor-foot">
    <span>${count} characters${estimate}</span>
    <${MarkdownHelpLink} />
  </div>`;
};

/**
 * A message box without tabs, toolbar or history, for chat composers.
 *
 * @param {MarkdownFieldProps & {wiring:Record<string,any>}} props - Control and accessible label wiring
 * @returns {Markup} The text box
 */
export const PlainEditor = props =>
  html`<div class="md-editor">
    <textarea
      ...${props.wiring}
      ref=${props.inputRef}
      rows=${props.rows ?? 4}
      value=${props.value}
      placeholder=${props.placeholder}
      spellcheck=${props.spellcheck ?? true}
      onInput=${(/** @type {Event} */ event) => props.onInput(/** @type {HTMLTextAreaElement} */ (event.currentTarget).value)}
      ...${props.textarea}
    ></textarea>
  </div>`;
