import footnote from '../../../vendor/markdown-it-footnote/index.mjs';
import MarkdownIt from '../../../vendor/markdown-it/markdown-it.esm.min.mjs';
import { recallMarkdown, rememberMarkdown } from './cache.mjs';
import {
  decorateContainer,
  deepestRule,
  detailsRule,
  footnoteDefinitionsRule,
  footnoteInlineRule,
  mathInlineRule,
} from './extensions.mjs';
import { boundMarkdown, MARKDOWN_LIMITS } from './limits.mjs';

/** @import { Node, Token } from './types.d.ts' */

/**
 * Configures aligned link and code syntax for both parse entry points.
 * @returns {any} Markdown-it instance
 */
const configured = () => {
  const instance = new MarkdownIt({
    html: false,
    linkify: true,
    maxNesting: MARKDOWN_LIMITS.maxNesting,
  });
  instance.linkify.set({ fuzzyLink: true });
  instance.inline.ruler.before('text', 'plain_math', mathInlineRule);
  return instance;
};

const inlineParser = configured();
const parser = configured();
parser.use(footnote);
parser.inline.ruler.at('footnote_inline', footnoteInlineRule);
parser.core.ruler.before(
  'footnote_tail',
  'footnote_definitions',
  footnoteDefinitionsRule
);
parser.block.ruler.before('html_block', 'details', detailsRule, {
  alt: ['paragraph', 'reference', 'blockquote'],
});
parser.block.ruler.before('blockquote', 'deepest', deepestRule);

const tags = new Set([
  'p',
  'blockquote',
  'li',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'em',
  'strong',
  's',
  'a',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'details',
  'summary',
]);
/**
 * Projects token metadata onto the only attributes supported by the renderer.
 * @param {Token} token - One parser token
 * @returns {Partial<Node>} Attributes for the known element
 */
const attributes = token => {
  const attrs = new Map(token.attrs ?? []);
  return {
    href: attrs.get(token.tag === 'img' ? 'src' : 'href'),
    align: /^text-align:(left|center|right)$/.exec(
      attrs.get('style') ?? ''
    )?.[1],
    start: attrs.has('start') ? Number(attrs.get('start')) : undefined,
    line: token.map?.[0],
  };
};

/**
 * Detects a closing fence so streaming diagrams wait for complete input.
 * @param {Token} token - Fence or indented code token
 * @param {string[]} lines - Source lines
 * @returns {Node} Code block
 */
const codeNode = (token, lines) => {
  const last = lines[(token.map?.[1] ?? 0) - 1] ?? '';
  const fence = /(?:^|[\s>])(`{3,}|~{3,})\s*$/.exec(last)?.[1];
  const incomplete =
    token.type === 'fence' &&
    ((token.map?.[1] ?? 0) - (token.map?.[0] ?? 0) < 2 ||
      !fence?.startsWith(token.markup));
  return {
    kind: 'code',
    text: token.content,
    info: token.info.trim().split(/\s+/, 1)[0],
    incomplete,
    children: [],
  };
};

/**
 * Represents plugin output and fixed one-shot tokens without using HTML.
 * @param {Token} token - One parser token
 * @param {string[]} lines - Source lines for fence completion
 * @returns {Node | null} The safe display representation
 */
const leaf = (token, lines) => {
  const text = token.content;
  /** @type {Node[]} */
  const children = [];
  if (token.type === 'text' && !text) {
    return null;
  }
  if (
    ['code_inline', 'text', 'hardbreak', 'softbreak', 'hr'].includes(token.type)
  ) {
    return { kind: token.type, text, children };
  }
  if (token.type === 'image') {
    return {
      kind: 'image',
      text: tokenText(token.children ?? []),
      children,
      ...attributes(token),
    };
  }
  if (token.type === 'fence' || token.type === 'code_block') {
    return codeNode(token, lines);
  }
  if (token.type === 'footnote_ref' || token.type === 'footnote_anchor') {
    return {
      kind: token.type,
      start: (token.meta?.id ?? 0) + 1,
      line: token.meta?.subId ?? 0,
      children,
    };
  }
  return null;
};

/**
 * Builds the structural allow-list from balanced parser tokens.
 * @param {Token[]} tokens - Parser output
 * @param {string[]} lines - Original source lines
 * @param {{ remaining: number }} budget - Shared depth-first token budget
 * @param {number} depthLeft - Available container levels
 * @returns {Node[]} The renderable tree
 */
const tree = (tokens, lines, budget, depthLeft) => {
  /** @type {Node} */
  const root = { kind: 'root', children: [] };
  const stack = [root];
  let nesting = 0;
  for (const token of tokens) {
    if (--budget.remaining < 0) {
      break;
    }
    const parent = /** @type {Node} */ (stack.at(-1));
    if (token.type === 'inline') {
      const container = stack.findLast(
        node => node.kind === 'li' || node.kind === 'blockquote'
      );
      if (container) {
        decorateContainer(container, token);
      }
      parent.children.push(
        ...tree(
          token.children ?? [],
          lines,
          budget,
          Math.max(0, depthLeft - nesting)
        )
      );
    } else if (token.nesting === -1) {
      if (nesting <= depthLeft) {
        stack.pop();
      }
      nesting -= 1;
    } else if (token.nesting === 1) {
      nesting += 1;
      if (nesting > depthLeft) {
        // Keep the text at the deepest retained level.
        continue;
      }
      const kind = tags.has(token.tag) ? token.tag : token.type;
      const node = {
        kind: token.hidden ? 'group' : kind,
        children: [],
        id: token.meta ? String(token.meta.id + 1) : undefined,
        ...attributes(token),
      };
      parent.children.push(node);
      stack.push(node);
    } else {
      const node = leaf(token, lines);
      if (node) {
        parent.children.push(node);
      }
    }
  }
  return root.children;
};

/**
 * Extracts plain text from parsed inline syntax for accessibility and labels.
 * @param {Token[]} tokens - Parsed tokens
 * @returns {string} Visible text
 */
const tokenText = tokens =>
  tokens
    .map(token => {
      if (token.children) {
        return tokenText(token.children);
      }
      return token.type.endsWith('break') ? ' ' : token.content;
    })
    .join('');

/**
 * Parses capped input and shares recent trees across dashboard consumers.
 * @param {string} input - Markdown source
 * @param {'block' | 'inline'} [mode] - Parser entry point
 * @returns {Node[]} A tree of renderable nodes
 */
export const parseMarkdown = (input, mode = 'block') => {
  const { source } = boundMarkdown(input);
  const found = recallMarkdown(source, mode);
  if (found) {
    return found;
  }
  const tokens =
    mode === 'inline'
      ? inlineParser.parseInline(source, {})
      : parser.parse(source, {});
  const budget = { remaining: MARKDOWN_LIMITS.maxNodes };
  const nodes = tree(
    tokens,
    source.split(/\r\n|\r|\n/),
    budget,
    MARKDOWN_LIMITS.maxNesting
  );
  if (budget.remaining < 0) {
    nodes.push({ kind: 'preview_limit', children: [] });
  }
  rememberMarkdown(source, mode, nodes);
  return nodes;
};

/**
 * Reads the shared syntax as plain text, capped before parsing.
 * @param {string} input - Markdown source
 * @returns {string} The visible words
 */
export const textOfMarkdown = input =>
  parser
    .parse(boundMarkdown(input).source, {})
    .map((/** @type {Token} */ token) => tokenText([token]))
    .filter(Boolean)
    .join(' ')
    .replaceAll(/\s+/gu, ' ')
    .trim();
