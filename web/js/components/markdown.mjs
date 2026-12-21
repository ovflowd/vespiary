import { parseMarkdown } from './markdown/parse.mjs';
import { renderNodes } from './markdown/render.mjs';

export { Markdown } from './markdown/index.mjs';
export { InlineCode } from './markdown/inline-code.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Format text inside a linked row without creating nested links.
 * @param {string} text - Message or title
 * @param {boolean} [linked] - Whether the text sits inside a link already
 * @returns {Markup} Escaped inline content
 */
export const inlineMarkdown = (text, linked = true) =>
  renderNodes(
    parseMarkdown(text, 'inline'),
    {
      props: { openRouteLinksInNewTab: true },
      prefix: 'md-row',
      firstHeading: 3,
    },
    linked
  );
