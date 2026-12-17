import { MAX_DEPTH, parseInline } from './inline.mjs';

/** @import { MdAlign, MdParsed } from './types.d.ts' */

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
export const QUOTE = /^ {0,3}>/;
export const LIST_ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;
const TABLE_DELIMITER =
  /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/**
 * Whether a line has only whitespace.
 *
 * @param {string} line - A line
 * @returns {boolean} True for a blank line
 */
export const isBlank = line => line.trim() === '';

/**
 * The number of leading spaces of a line.
 *
 * @param {string} line - A line
 * @returns {number} Its indentation
 */
export const indentOf = line => line.length - line.trimStart().length;

/**
 * Removes up to `count` leading spaces.
 *
 * @param {string} line - A line
 * @param {number} count - Spaces to remove at most
 * @returns {string} The line, dedented
 */
export const dedent = (line, count) =>
  line.slice(Math.min(count, indentOf(line), line.length));

/**
 * The cells of a table row, without the outer pipes. `\|` is a literal pipe.
 *
 * @param {string} line - The row
 * @returns {string[]} The trimmed cell texts
 */
const splitRow = line => {
  let row = line.trim();
  if (row.startsWith('|')) {
    row = row.slice(1);
  }

  if (row.endsWith('|') && !row.endsWith('\\|')) {
    row = row.slice(0, -1);
  }

  const cells = [];
  let cell = '';
  for (let index = 0; index < row.length; index += 1) {
    const char = row[index];
    if (char === '\\' && row[index + 1] === '|') {
      cell += '|';
      index += 1;
    } else if (char === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += char;
    }
  }

  cells.push(cell.trim());

  return cells;
};

/**
 * Whether a table starts at a line: a row with pipes over a delimiter row
 * with as many cells.
 *
 * @param {string[]} lines - The lines
 * @param {number} index - The candidate header row
 * @returns {boolean} True when a table starts here
 */
const tableStartsAt = (lines, index) => {
  const header = lines[index];
  const delimiter = lines[index + 1];

  return (
    header !== undefined &&
    delimiter !== undefined &&
    header.includes('|') &&
    delimiter.includes('|') &&
    TABLE_DELIMITER.test(delimiter) &&
    splitRow(header).length === splitRow(delimiter).length
  );
};

/**
 * Whether a line starts a block that ends a paragraph. As in CommonMark, an
 * ordered list interrupts a paragraph only when it starts at 1, so a sentence
 * that wraps before "2024. was…" stays a sentence.
 *
 * @param {string[]} lines - The lines
 * @param {number} index - The line to look at
 * @param {number} depth - Nesting depth of the paragraph
 * @returns {boolean} True when the line starts another block
 */
export const interruptsParagraph = (lines, index, depth) => {
  const line = lines[index];
  if (
    FENCE.test(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    tableStartsAt(lines, index)
  ) {
    return true;
  }

  if (depth >= MAX_DEPTH) {
    return false;
  }

  if (QUOTE.test(line)) {
    return true;
  }

  const item = LIST_ITEM.exec(line);
  if (!item || !item[4]?.trim()) {
    return false;
  }

  return !/^\d/.test(item[2]) || Number.parseInt(item[2], 10) === 1;
};

/**
 * A fenced code block; an unclosed fence runs to the end of the text.
 *
 * @param {string[]} lines - The lines
 * @param {number} index - The opening fence
 * @returns {MdParsed | null} The block, or null when no fence starts here
 */
export const parseFence = (lines, index) => {
  const open = FENCE.exec(lines[index]);
  if (!open) {
    return null;
  }

  const marker = open[1];
  const indent = indentOf(lines[index]);
  const body = [];
  let next = index + 1;
  while (next < lines.length) {
    const close = FENCE_CLOSE.exec(lines[next]);
    next += 1;
    if (
      close &&
      close[1][0] === marker[0] &&
      close[1].length >= marker.length
    ) {
      break;
    }

    body.push(dedent(lines[next - 1], indent));
  }

  return {
    block: { type: 'code', lang: open[2], text: body.join('\n') },
    next,
  };
};

/**
 * An ATX heading (`# Title`), closing hashes dropped.
 *
 * @param {string[]} lines - The lines
 * @param {number} index - The line
 * @param {number} depth - Nesting depth
 * @returns {MdParsed | null} The block, or null when no heading starts here
 */
export const parseHeading = (lines, index, depth) => {
  const match = HEADING.exec(lines[index]);
  if (!match) {
    return null;
  }

  const text = (match[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim();

  return {
    block: {
      type: 'heading',
      level: match[1].length,
      children: parseInline(text, depth),
    },
    next: index + 1,
  };
};

/**
 * A thematic break (`---`, `***`, `___`).
 *
 * @param {string[]} lines - The lines
 * @param {number} index - The line
 * @returns {MdParsed | null} The block, or null when no rule is here
 */
export const parseRule = (lines, index) =>
  RULE.test(lines[index]) ? { block: { type: 'rule' }, next: index + 1 } : null;

/**
 * A GitHub-style table: header, delimiter row, then rows up to a blank line
 * or a line without a pipe.
 *
 * @param {string[]} lines - The lines
 * @param {number} index - The header row
 * @param {number} depth - Nesting depth
 * @returns {MdParsed | null} The block, or null when no table starts here
 */
export const parseTable = (lines, index, depth) => {
  if (!tableStartsAt(lines, index)) {
    return null;
  }

  const head = splitRow(lines[index]);
  /** @type {MdAlign[]} */
  const align = splitRow(lines[index + 1]).map(cell => {
    if (cell.startsWith(':') && cell.endsWith(':')) {
      return 'center';
    }

    if (cell.endsWith(':')) {
      return 'right';
    }

    return cell.startsWith(':') ? 'left' : null;
  });
  const rows = [];
  let next = index + 2;
  while (
    next < lines.length &&
    !isBlank(lines[next]) &&
    lines[next].includes('|')
  ) {
    const cells = splitRow(lines[next]);
    rows.push(head.map((_, column) => parseInline(cells[column] ?? '', depth)));
    next += 1;
  }

  return {
    block: {
      type: 'table',
      align,
      head: head.map(cell => parseInline(cell, depth)),
      rows,
    },
    next,
  };
};

/**
 * A paragraph: lines up to a blank line or the start of another block.
 *
 * @param {string[]} lines - The lines
 * @param {number} index - Its first line
 * @param {number} depth - Nesting depth
 * @returns {MdParsed} The block
 */
export const parseParagraph = (lines, index, depth) => {
  const text = [lines[index].trim()];
  let next = index + 1;
  while (
    next < lines.length &&
    !isBlank(lines[next]) &&
    !interruptsParagraph(lines, next, depth)
  ) {
    text.push(lines[next].trim());
    next += 1;
  }

  return {
    block: { type: 'paragraph', children: parseInline(text.join('\n'), depth) },
    next,
  };
};
