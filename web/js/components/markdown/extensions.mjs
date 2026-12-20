/** @import { Node, Token } from './types.d.ts' */

const ALERT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i;
const TASK = /^\[([ xX])\](?:[ \t]+|$)/;
const TASK_LINE = /^(\s*(?:>\s*)*(?:[-+*]|\d{1,9}[.)])\s+\[)[ xX](\])/;

/**
 * Updates only the task marker on the originating source line.
 * @param {string} source - Editable Markdown
 * @param {number} line - Zero-based source line
 * @param {boolean} checked - New value
 * @returns {string} The updated source
 */
export const toggleTask = (source, line, checked) => {
  const lines = source.split(/(\r\n|\n|\r)/);
  const index = line * 2;
  if (lines[index] !== undefined) {
    lines[index] = lines[index].replace(
      TASK_LINE,
      `$1${checked ? 'x' : ' '}$2`
    );
  }
  return lines.join('');
};

/**
 * Reads a Markdown-it block line at its current container indentation.
 * @param {any} state - Parser block state
 * @param {number} line - Source line number
 * @returns {string} The line content
 */
const blockLine = (state, line) =>
  state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);

/**
 * Recognizes the Markdown details form with a summary on its own line.
 * @param {any} state - Parser block state
 * @param {number} start - Opening line
 * @param {number} end - Container boundary
 * @param {boolean} silent - Whether the parser is probing for a block
 * @returns {boolean} Whether a complete details block was recognized
 */
export const detailsRule = (state, start, end, silent) => {
  if (
    state.sCount[start] - state.blkIndent >= 4 ||
    !/^<details>\s*$/i.test(blockLine(state, start))
  ) {
    return false;
  }
  const summary = /^<summary>(.*)<\/summary>\s*$/i.exec(
    blockLine(state, start + 1)
  );
  if (!summary || state.level >= state.md.options.maxNesting) {
    return false;
  }
  let close = start + 2;
  for (; close < end; close++) {
    const line = blockLine(state, close);
    if (/^<details>\s*$/i.test(line)) {
      return false;
    }
    if (/^<\/details>\s*$/i.test(line)) {
      break;
    }
  }
  if (close === end) {
    return false;
  }
  if (!silent) {
    state.push('details_open', 'details', 1);
    state.push('summary_open', 'summary', 1);
    const token = state.push('inline', '', 0);
    token.content = summary[1];
    token.children = [];
    state.push('summary_close', 'summary', -1);
    state.md.block.tokenize(state, start + 2, close);
    state.push('details_close', 'details', -1);
    state.line = close + 1;
  }
  return true;
};

/**
 * Pulls a leading GFM task or alert marker out of a paragraph's first text node.
 * @param {Node} container - The open container
 * @param {Token} token - Inline token from the parser
 */
export const decorateContainer = (container, token) => {
  const first = token.children?.[0];
  if (!first || first.type !== 'text' || token.map?.[0] !== container.line) {
    return;
  }
  const task = container.kind === 'li' && TASK.exec(token.content);
  const alert = container.kind === 'blockquote' && ALERT.exec(token.content);
  if (task) {
    container.checked = task[1]?.toLowerCase() === 'x';
    first.content = first.content.slice(task[0].length);
  } else if (alert) {
    container.info = alert[1]?.toLowerCase();
    first.content = first.content.slice(alert[0].trimEnd().length);
    if (token.children?.[1]?.type === 'softbreak') {
      token.children.splice(1, 1);
    }
  }
};

const INLINE_MATH =
  /\$(?![\s$])((?:[^$\\\n]|\\[^\n]){1,1000})(?<!\s)\$(?![\d$])/y;

/**
 * Displays inline math as plain code without loading a typesetter.
 * @param {any} state - Parser inline state
 * @param {boolean} silent - Whether the parser is probing for a span
 * @returns {boolean} Whether a complete math span was recognized
 */
export const mathInlineRule = (state, silent) => {
  if (state.src[state.pos] !== '$') {
    return false;
  }
  INLINE_MATH.lastIndex = state.pos;
  const match = INLINE_MATH.exec(state.src);
  if (!match || INLINE_MATH.lastIndex > state.posMax) {
    return false;
  }
  if (!silent) {
    state.push('code_inline', 'code', 0).content = match[1];
  }
  state.pos = INLINE_MATH.lastIndex;
  return true;
};
