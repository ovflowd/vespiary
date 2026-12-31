import { classes, html } from '../lib/html.mjs';
import { jobWords } from '../lib/job-references.mjs';
import { diffLanguage, HighlightedCode } from './markdown/code.mjs';
import { inlineReferences } from './reference-inline.mjs';

/** @import { Ref } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/**
 * @typedef {object} LogBoxProps
 * @property {Markup} [header] - Previous page marker
 * @property {string} label - Accessible name, e.g. `Agent output`
 * @property {string} text - The text, shown as is
 * @property {string} [empty] - What to show without text, `(empty)` by default
 * @property {boolean} [literal] - Show plain text without resolving references
 * @property {boolean} [references] - Resolve URLs in job output
 * @property {boolean} [diffs] - Highlight unified diffs
 * @property {boolean} [tall] - Grow to most of the screen before scrolling
 * @property {boolean} [terminal] - Terminal output: keep its own line breaks
 * and shrink the font to fit its widest line, down to a readable size
 * @property {Ref<HTMLPreElement>} [boxRef] - The text element, for callers
 * that scroll it
 * @property {() => void} [onScroll] - Called when the text scrolls
 */

/** The most links in highlighted output, whose lines are linked one by one. */
const MAX_LINKS = 64;

/**
 * @param {string} text - Output
 * @param {boolean} [references] - Whether to resolve URLs too
 * @returns {Markup} The text with its links
 */
const linked = (text, references) =>
  references
    ? inlineReferences(text, true).map(part =>
        typeof part === 'string' ? jobWords(part) : part
      )
    : jobWords(text);

/**
 * @param {boolean} [references] - Whether to resolve URLs too
 * @returns {(line: string) => Markup} Links lines until there are enough
 */
const lineLinks = references => {
  let count = 0;
  return line => {
    if (count >= MAX_LINKS) {
      return line;
    }
    const parts = linked(line, references);
    count += [parts].flat(2).filter(part => typeof part === 'object').length;
    return parts;
  };
};

/**
 * Monospace text on a dark panel: logs, terminal output, raw JSON. It scrolls
 * by itself and is a named region that takes keyboard focus, so it can be
 * found and scrolled without a mouse (a bare `pre` may not carry a name).
 *
 * The text sits in a container whether or not it is a terminal view, the one
 * its terminal font is sized against, so switching `terminal` keeps the same
 * text element and where the reader scrolled to.
 *
 * @param {LogBoxProps} props - The text, its name and how it is laid out
 * @returns {Markup} The text panel
 */
export const LogBox = ({
  header,
  label,
  text,
  empty = '(empty)',
  tall,
  references,
  diffs,
  literal,
  terminal,
  boxRef,
  onScroll,
}) => {
  let content = literal ? text : linked(text, references);
  const language = diffs && !literal ? diffLanguage(text) : undefined;
  if (language) {
    content = html`<${HighlightedCode}
      text=${text}
      language=${language}
      fallback=${content}
      inline=${lineLinks(references)}
    />`;
  }
  return html`<div class=${terminal ? 'terminal-fit' : undefined}>
    <pre
      ref=${boxRef}
      class=${classes('log', tall && 'tall', terminal && 'terminal')}
      role="region"
      tabindex="0"
      aria-label=${label}
      onScroll=${onScroll}
    >
${header}${text ? content : empty}</pre>
  </div>`;
};
