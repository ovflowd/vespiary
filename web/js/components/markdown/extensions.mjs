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

const DETAILS_TAG = /^<(\/?)details>\s*$/i;

/**
 * Finds tag lines protected by matched backticks in a paragraph.
 * @param {any} state - Parser probe state
 * @param {number} end - Container boundary
 * @returns {Set<number>} Protected line numbers
 */
const codeSpanTags = (state, end) => {
  const start = state.line;
  const terminators = state.md.block.ruler
    .getRules('paragraph')
    .filter((/** @type {Function} */ rule) => rule !== detailsRule);
  let stop = start + 1;
  for (; stop < end && !state.isEmpty(stop); stop++) {
    const indent = state.sCount[stop] - state.blkIndent;
    if (indent < 0) {
      break;
    }
    if (
      indent < 4 &&
      (/^(?:=+|-+)[ \t]*$/.test(blockLine(state, stop)) ||
        terminators.some((/** @type {Function} */ rule) =>
          rule(state, stop, end, true)
        ))
    ) {
      break;
    }
  }
  // Markdown-it's block input has already had NULs replaced. Mark each tag
  // so its line survives the inline parser's code span whitespace folding.
  const source = state
    .getLines(start, stop, state.blkIndent, false)
    .split('\n')
    .map((/** @type {string} */ line, /** @type {number} */ index) =>
      DETAILS_TAG.test(line.trim()) ? `\0${start + index}\0${line}` : line
    )
    .join('\n');
  /** @type {Token[]} */
  const tokens = [];
  // Keep definitions visible, but let only the real inline pass number footnotes.
  const env = {
    ...state.env,
    footnotes: { refs: { ...state.env.footnotes?.refs } },
  };
  state.md.inline.parse(source, state.md, env, tokens);
  const protectedLines = new Set();
  /** @param {Token} token - Inline token, possibly inside an image description */
  const visit = token => {
    token.children?.forEach(visit);
    if (token.type === 'code_inline') {
      for (const match of token.content.matchAll(/\0(\d+)\0/g)) {
        protectedLines.add(Number(match[1]));
      }
    }
  };
  tokens.forEach(visit);
  return protectedLines;
};

/**
 * A tag inside inline code cannot interrupt a paragraph during either
 * disclosure lookahead or normal block tokenization.
 * @param {any} state - Parser block state
 * @param {number} start - Tag line
 * @param {number} end - Container boundary
 * @returns {boolean} Whether the tag belongs to a code span
 */
const inCodeSpan = (state, start, end) => {
  if (state.parentType !== 'paragraph') {
    return false;
  }
  const { line, blkIndent, level } = state;
  const key = `${line}:${end}:${blkIndent}:${level}`;
  if (state.detailsSpan?.key !== key) {
    if (
      !state.src.slice(state.bMarks[line], state.bMarks[start]).includes('`')
    ) {
      return false;
    }
    state.detailsSpan = { key, lines: codeSpanTags(state, end) };
  }
  return state.detailsSpan.lines.has(start);
};

/**
 * Ends lookahead at the next tag in the current Markdown container.
 * @param {any} state - Parser probe state
 * @param {number} start - Tag line
 * @param {number} end - Container boundary
 * @param {boolean} silent - Whether another block is probing for a terminator
 * @returns {boolean} Whether the tag interrupts the current block
 */
const detailsBoundaryRule = (state, start, end, silent) => {
  const boundary = state.detailsBoundary;
  const indent = state.sCount[start] - boundary.indent;
  if (indent < 0 || indent >= 4) {
    return false;
  }
  const tag = DETAILS_TAG.exec(blockLine(state, start));
  if (!tag) {
    return false;
  }
  // Interrupt a child block, such as a table or a lazy list paragraph, so
  // Markdown-it can decide which container owns the tag.
  if (silent) {
    return !inCodeSpan(state, start, end);
  }
  if (state.level !== boundary.level) {
    return false;
  }
  // A second opening tag at this level leaves the initial one unmatched.
  boundary.close = tag[1] === '/' ? start : -1;
  state.line = end;
  return true;
};

/**
 * Uses the block tokenizer to skip code and nested containers during lookahead.
 * @param {any} state - Parser block state
 * @param {number} start - First body line
 * @param {number} end - Container boundary
 * @returns {number} Closing line or -1 for ordinary Markdown
 */
const findDetailsClose = (state, start, end) => {
  // Block rules restore temporary line offsets. Tokens and definitions created
  // during lookahead belong to the probe alone.
  const boundary = { level: state.level, indent: state.blkIndent, close: -1 };
  const probe = Object.assign(Object.create(state), {
    tokens: [],
    env: {},
    detailsBoundary: boundary,
  });
  state.md.block.tokenize(probe, start, end);
  // Lazy continuation lines can belong to a paragraph across an outdent, but
  // cannot extend a disclosure past the container's explicit indentation.
  for (let line = start; line < boundary.close; line++) {
    if (state.sCount[line] < state.blkIndent && !state.isEmpty(line)) {
      return -1;
    }
  }
  return boundary.close;
};

/**
 * Recognizes the Markdown details form with a summary on its own line.
 * @param {any} state - Parser block state
 * @param {number} start - Opening line
 * @param {number} end - Container boundary
 * @param {boolean} silent - Whether the parser is probing for a block
 * @returns {boolean} Whether a complete details block was recognized
 */
export const detailsRule = (state, start, end, silent) => {
  if (state.detailsBoundary) {
    return detailsBoundaryRule(state, start, end, silent);
  }
  const indent = state.sCount[start] - state.blkIndent;
  if (indent < 0 || indent >= 4) {
    return false;
  }
  const summaryIndent = state.sCount[start + 1] - state.blkIndent;
  if (
    DETAILS_TAG.exec(blockLine(state, start))?.[1] !== '' ||
    start + 2 >= end ||
    summaryIndent < 0 ||
    summaryIndent >= 4 ||
    state.level >= state.md.options.maxNesting
  ) {
    return false;
  }
  const summary = /^<summary>(.*)<\/summary>\s*$/i.exec(
    blockLine(state, start + 1)
  );
  if (!summary || (silent && inCodeSpan(state, start, end))) {
    return false;
  }
  const close = findDetailsClose(state, start + 2, end);
  if (close === -1) {
    return false;
  }
  if (!silent) {
    state.push('details_open', 'details', 1);
    state.push('summary_open', 'summary', 1);
    const token = state.push('inline', '', 0);
    token.content = summary[1];
    token.children = [];
    state.push('summary_close', 'summary', -1);
    const lineMax = state.lineMax;
    state.lineMax = close;
    state.md.block.tokenize(state, start + 2, close);
    state.lineMax = lineMax;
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
