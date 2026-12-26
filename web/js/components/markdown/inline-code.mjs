import { h } from 'preact';

import MarkdownIt from '../../../vendor/markdown-it/markdown-it.esm.min.mjs';
import { MARKDOWN_LIMITS } from './limits.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Token } from './types.d.ts' */

const parser = new MarkdownIt({ html: false });
parser.inline.ruler.enableOnly(['text', 'backticks']);
parser.inline.ruler2.enableOnly(['fragments_join']);

/**
 * Keeps trusted system hints literal apart from inline code spans.
 * @param {{text?: string | null}} props - Hint text
 * @returns {Markup} Literal text with code
 */
export const InlineCode = ({ text }) => {
  const source = text ?? '';
  if (source.length > MARKDOWN_LIMITS.maxChars) {
    return source;
  }
  const [root] = /** @type {Token[]} */ (parser.parseInline(source, {}));
  return (
    root?.children?.map(token =>
      token.type === 'code_inline'
        ? h('code', null, token.content)
        : token.content
    ) ?? source
  );
};
