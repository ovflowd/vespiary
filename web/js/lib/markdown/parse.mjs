/**
 * A small Markdown parser for the prose agents write: the board, requests,
 * replies, approval summaries and job results. It returns a plain tree that
 * components/markdown.mjs turns into Preact nodes, so text never becomes HTML:
 * raw HTML stays literal text, and a link keeps only an http(s), mailto or
 * in-app (`#/…`) address. Images become links, so a board never loads a
 * remote file by itself.
 *
 * It covers CommonMark's common subset plus GitHub's tables, strikethrough
 * and bare URLs. A line break inside a paragraph stays a line break, as in a
 * chat message, because agents and people format with single newlines.
 */

import {
  dedent,
  indentOf,
  interruptsParagraph,
  isBlank,
  LIST_ITEM,
  parseFence,
  parseHeading,
  parseParagraph,
  parseRule,
  parseTable,
  QUOTE,
} from './blocks.mjs';
import { MAX_DEPTH } from './inline.mjs';

/** @import { MdBlock, MdParsed } from './types.d.ts' */

/**
 * Longer texts are shown as plain text: the parser is meant for status notes,
 * not for megabytes of agent output.
 */
export const MAX_MARKDOWN_CHARS = 100_000;

/**
 * A block quote, with lazy continuation of its last paragraph.
 *
 * @param {string[]} lines - The lines
 * @param {number} index - The first `>` line
 * @param {number} depth - Nesting depth
 * @returns {MdParsed | null} The block, or null when no quote starts here
 */
const parseQuote = (lines, index, depth) => {
  if (depth >= MAX_DEPTH || !QUOTE.test(lines[index])) {
    return null;
  }

  const inner = [];
  let next = index;
  while (next < lines.length) {
    const line = lines[next];
    if (QUOTE.test(line)) {
      inner.push(line.replace(/^ {0,3}> ?/, ''));
    } else if (
      isBlank(line) ||
      isBlank(inner.at(-1) ?? '') ||
      interruptsParagraph(lines, next, depth)
    ) {
      break;
    } else {
      inner.push(line);
    }

    next += 1;
  }

  return {
    block: { type: 'quote', children: parseBlocks(inner, depth + 1) },
    next,
  };
};

/**
 * What sets one list apart from the next: the bullet character, or the `.`
 * or `)` after an ordered marker's number.
 *
 * @param {string} marker - A list marker
 * @returns {string} Its kind
 */
const kindOf = marker => (/^\d/.test(marker) ? `1${marker.at(-1)}` : marker);

/**
 * The kind of list item a line starts, or an empty string.
 *
 * @param {string[]} lines - The lines
 * @param {number} index - The line
 * @returns {string} The item's kind, or '' when the line is no item
 */
const itemKindAt = (lines, index) => {
  const match = LIST_ITEM.exec(lines[index] ?? '');

  return match ? kindOf(match[2]) : '';
};

/**
 * One list item: its marker line and every following line indented past the
 * marker, plus lazy continuation lines of its last paragraph.
 *
 * @param {string[]} lines - The lines
 * @param {number} index - The item's marker line
 * @param {number} depth - Nesting depth of the list
 * @returns {{ body: string[], next: number, looseInside: boolean,
 * blankAfter: boolean }} The item's lines dedented, the next line, whether a
 * blank line separates blocks inside it, and whether blank lines end it
 */
const parseItem = (lines, index, depth) => {
  const match = /** @type {RegExpExecArray} */ (LIST_ITEM.exec(lines[index]));
  const markerIndent = match[1].length;
  const contentIndent =
    markerIndent + match[2].length + Math.min(match[3]?.length ?? 1, 4);
  const body = [match[4] ?? ''];
  let looseInside = false;
  let blankAfter = false;
  let next = index + 1;

  for (; next < lines.length; next += 1) {
    const line = lines[next];
    if (isBlank(line)) {
      body.push('');
      blankAfter = true;
    } else if (indentOf(line) > markerIndent) {
      looseInside ||= blankAfter;
      blankAfter = false;
      body.push(dedent(line, contentIndent));
    } else if (
      blankAfter ||
      LIST_ITEM.test(line) ||
      interruptsParagraph(lines, next, depth)
    ) {
      break;
    } else {
      body.push(line.trimStart());
    }
  }

  while (body.length > 1 && isBlank(body.at(-1) ?? '')) {
    body.pop();
  }

  return { body, next, looseInside, blankAfter };
};

/**
 * A list. A line indented past an item's marker belongs to that item, which
 * nests lists written with two spaces as well as four. A blank line between
 * items or blocks makes the list loose, so its items get paragraphs.
 *
 * @param {string[]} lines - The lines
 * @param {number} index - The first item
 * @param {number} depth - Nesting depth
 * @returns {MdParsed | null} The block, or null when no list starts here
 */
const parseList = (lines, index, depth) => {
  const first = LIST_ITEM.exec(lines[index]);
  if (depth >= MAX_DEPTH || !first) {
    return null;
  }

  const kind = kindOf(first[2]);
  /** @type {string[][]} */
  const items = [];
  let loose = false;
  let next = index;
  while (itemKindAt(lines, next) === kind) {
    const item = parseItem(lines, next, depth);
    items.push(item.body);
    next = item.next;
    const continues = itemKindAt(lines, next) === kind;
    loose ||= item.looseInside || (item.blankAfter && continues);
  }

  // The last item took trailing blank lines with it; give them back.
  while (next > index + 1 && isBlank(lines[next - 1])) {
    next -= 1;
  }

  const ordered = kind.startsWith('1');

  return {
    block: {
      type: 'list',
      ordered,
      start: ordered ? Number.parseInt(first[2], 10) : 1,
      loose,
      items: items.map(body => parseBlocks(body, depth + 1)),
    },
    next,
  };
};

const BLOCK_PARSERS = [
  parseFence,
  parseHeading,
  parseRule,
  parseQuote,
  parseList,
  parseTable,
];

/**
 * Splits lines into blocks.
 *
 * @param {string[]} lines - The lines, without line endings
 * @param {number} depth - How deeply these blocks are nested
 * @returns {MdBlock[]} The blocks
 */
const parseBlocks = (lines, depth) => {
  /** @type {MdBlock[]} */
  const blocks = [];
  let index = 0;
  while (index < lines.length) {
    if (isBlank(lines[index])) {
      index += 1;
      continue;
    }

    let parsed = null;
    for (const parse of BLOCK_PARSERS) {
      parsed = parse(lines, index, depth);
      if (parsed) {
        break;
      }
    }

    const { block, next } = parsed ?? parseParagraph(lines, index, depth);
    blocks.push(block);
    index = next;
  }

  return blocks;
};

/**
 * Parses Markdown into a tree of blocks and inline nodes. Nothing in the
 * result is HTML: strings are text to show as is.
 *
 * @param {string} text - The Markdown
 * @returns {MdBlock[]} The blocks
 */
export const parseMarkdown = text => {
  const lines = text
    .replaceAll(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/^\t+/, tabs => '    '.repeat(tabs.length)));

  return parseBlocks(lines, 0);
};
