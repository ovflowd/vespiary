import { h } from 'preact';

import { classes } from '../lib/html.mjs';
import { parseCodeSpans, parseInline } from '../lib/markdown/inline.mjs';
import { MAX_MARKDOWN_CHARS, parseMarkdown } from '../lib/markdown/parse.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { MdBlock, MdInline } from '../lib/markdown/types.d.ts' */

/**
 * Card titles are h2, so a Markdown `#` becomes an h3 and the page outline
 * stays in order.
 */
const HEADING_OFFSET = 2;

/** Table cell classes for each column alignment. */
const ALIGN_CLASSES = {
  left: undefined,
  center: 'align-center',
  right: 'align-right',
};

/**
 * Turns inline nodes into Preact nodes. Strings stay strings, which Preact
 * escapes, and links get only the attributes set here.
 *
 * @param {MdInline[]} nodes - Inline nodes
 * @returns {Markup[]} Preact children
 */
const renderInline = nodes =>
  nodes.map(node => {
    if (typeof node === 'string') {
      return node;
    }

    switch (node.type) {
      case 'break': {
        return h('br', null);
      }

      case 'code': {
        return h('code', null, node.text);
      }

      case 'link': {
        // In-app links navigate the dashboard; anything else opens apart from
        // it, without handing it a window reference or the page address. The
        // title shows the real address, since the text may claim another.
        const external = !node.href.startsWith('#/');

        return h(
          'a',
          external
            ? {
                href: node.href,
                title: node.href,
                target: '_blank',
                rel: 'noopener noreferrer',
              }
            : { href: node.href },
          renderInline(node.children)
        );
      }

      default: {
        return h(node.type, null, renderInline(node.children));
      }
    }
  });

/**
 * The content of a list item: a tight list shows its paragraphs as bare text,
 * so items do not gain paragraph margins.
 *
 * @param {MdBlock[]} blocks - The item's blocks
 * @param {boolean} loose - Whether the list is loose
 * @returns {Markup[]} Preact children
 */
const renderItem = (blocks, loose) =>
  loose
    ? renderBlocks(blocks)
    : blocks.flatMap(block =>
        block.type === 'paragraph'
          ? renderInline(block.children)
          : renderBlocks([block])
      );

/**
 * Turns blocks into Preact nodes.
 *
 * @param {MdBlock[]} blocks - Blocks
 * @returns {Markup[]} Preact nodes
 */
const renderBlocks = blocks =>
  blocks.map(block => {
    switch (block.type) {
      case 'paragraph': {
        return h('p', null, renderInline(block.children));
      }

      case 'heading': {
        const level = Math.min(block.level + HEADING_OFFSET, 6);

        return h(`h${level}`, null, renderInline(block.children));
      }

      case 'code': {
        // Long lines scroll sideways, so the block takes keyboard focus like
        // the dashboard's other scrolling text.
        return h('pre', { tabindex: 0 }, h('code', null, block.text));
      }

      case 'list': {
        const props =
          block.ordered && block.start !== 1 ? { start: block.start } : null;

        return h(
          block.ordered ? 'ol' : 'ul',
          props,
          block.items.map(item => h('li', null, renderItem(item, block.loose)))
        );
      }

      case 'quote': {
        return h('blockquote', null, renderBlocks(block.children));
      }

      case 'rule': {
        return h('hr', null);
      }

      default: {
        /**
         * One row of cells.
         *
         * @param {'th' | 'td'} tag - Cell element
         * @param {MdInline[][]} cells - The cells
         * @returns {Markup} The row
         */
        const row = (tag, cells) =>
          h(
            'tr',
            null,
            cells.map((cell, column) =>
              h(
                tag,
                { class: ALIGN_CLASSES[block.align[column] ?? 'left'] },
                renderInline(cell)
              )
            )
          );

        return h(
          'div',
          { class: 'table-wrap', tabindex: 0 },
          h(
            'table',
            null,
            h('thead', null, row('th', block.head)),
            h(
              'tbody',
              null,
              block.rows.map(cells => row('td', cells))
            )
          )
        );
      }
    }
  });

/**
 * Agent- or person-written Markdown, rendered as Preact nodes and never as
 * HTML (see lib/markdown/parse.mjs for the syntax and safeHref in
 * lib/markdown/inline.mjs for the addresses allowed). A text too long to parse
 * cheaply is shown as plain, wrapped text.
 *
 * @param {{ text: string | null | undefined, class?: string }} props - The
 * Markdown, and extra classes for the wrapper
 * @returns {Markup} The rendered text
 */
export const Markdown = ({ text, class: extra }) => {
  const source = text ?? '';
  if (source.length > MAX_MARKDOWN_CHARS) {
    return h('pre', { class: classes('prose', extra) }, source);
  }

  return h(
    'div',
    { class: classes('markdown', extra) },
    renderBlocks(parseMarkdown(source))
  );
};

/**
 * One line of server text, such as an integration's detail, with its
 * `code` spans shown as code and every other character as written: no links,
 * no emphasis, never HTML. A line too long to parse cheaply stays plain text.
 *
 * @param {{ text: string | null | undefined }} props - The line
 * @returns {Markup} The line's nodes, without a wrapper
 */
export const InlineCode = ({ text }) => {
  const source = text ?? '';
  if (source.length > MAX_MARKDOWN_CHARS) {
    return source;
  }

  return parseCodeSpans(source).map(node =>
    typeof node === 'string' ? node : h('code', null, node.text)
  );
};

/**
 * Format text inside a linked row without creating nested links.
 * @param {string} text - Message or title
 * @returns {Markup} Escaped inline content
 */
export const inlineMarkdown = text =>
  text.length > MAX_MARKDOWN_CHARS
    ? text
    : renderInline(parseInline(text, 0, true));
