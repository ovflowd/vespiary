import { MARKDOWN_LIMITS } from './limits.mjs';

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
const HTML_DETAILS_OPEN = /^<details(?=[ \t>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/i;
const HTML_DETAILS_CLOSE = /^<\/details[ \t]*>[ \t]*$/i;
const SUMMARY = /^<summary>(.*)<\/summary>\s*$/i;
const HTML_SUMMARY =
  /^<summary(?:[ \t]+[^\s"'<>/=]+(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'`=<>]+))?)*[ \t]*>.*<\/summary[ \t]*>[ \t]*$/i;

/** Match disclosure boundaries, including raw HTML in outcome reports.
 * @param {any} state - Parser block state
 * @param {string} line - Candidate tag line
 * @returns {'open'|'close'|undefined} Boundary kind */
const detailsTag = (state, line) => {
  const tag = DETAILS_TAG.exec(line);
  if (tag) {
    return tag[1] === '/' ? 'close' : 'open';
  }
  if (state.env.htmlDetails) {
    const opening = HTML_DETAILS_OPEN.exec(line);
    if (opening) {
      const rest = line.slice(opening[0].length).trimStart();
      if (!rest || HTML_SUMMARY.test(rest)) {
        return 'open';
      }
    }
    if (HTML_DETAILS_CLOSE.test(line)) {
      return 'close';
    }
  }
};

/**
 * Reads a paragraph without letting disclosure tags interrupt it.
 * @param {any} state - Parser probe state
 * @param {number} end - Container boundary
 * @returns {string} Paragraph source
 */
const paragraphSource = (state, end) => {
  const start = state.line;
  const terminators = state.md.block.ruler
    .getRules('paragraph')
    .filter((/** @type {Function} */ rule) => rule !== detailsRule);
  let stop = start + 1;
  for (; stop < end && !state.isEmpty(stop); stop++) {
    const indent = state.sCount[stop] - state.blkIndent;
    // List paragraphs can continue across an outdent. Markdown-it marks
    // lazy quote lines with a negative count and skips terminators there.
    if (state.sCount[stop] < 0) {
      continue;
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
  return state.getLines(start, stop, state.blkIndent, false);
};

/**
 * Finds tag lines protected by matched backticks in a paragraph.
 * @param {any} state - Parser probe state
 * @param {number} start - First paragraph line
 * @param {string} paragraph - Markdown inline source
 * @returns {Set<number>} Protected line numbers
 */
const codeSpanTags = (state, start, paragraph) => {
  // Markdown-it's block input has already had NULs replaced. Mark each tag
  // so its line survives the inline parser's code span whitespace folding.
  const source = paragraph
    .split('\n')
    .map((line, index) =>
      detailsTag(state, line.trim()) ? `\0${start + index}\0${line}` : line
    )
    .join('\n');
  /** @type {Token[]} */
  const tokens = [];
  // Keep definitions visible, but let only the real inline pass number footnotes.
  const env = {
    ...state.env,
    footnotes: {
      refs: { ...state.env.footnotes?.refs },
      list: /** @type {{ tokens?: Token[] }[]} */ ([]),
    },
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
  for (const note of env.footnotes.list) {
    note.tokens?.forEach(visit);
  }
  return protectedLines;
};

/**
 * Markdown-it tests quote continuations before parsing the paragraphs.
 * Restore the quote markers already consumed and let the block parser
 * find the paragraphs, including any lazy continuation lines.
 * @param {any} state - Blockquote probe state
 * @param {number} tag - Candidate line
 * @param {number} end - Container boundary
 * @returns {Set<number>} Protected line numbers
 */
const quoteSpanTags = (state, tag, end) => {
  const { line } = state;
  const lines = [];
  for (let i = line; i < end; i++) {
    if (i >= tag && state.isEmpty(i)) {
      break;
    }
    const prefix = i < tag && state.sCount[i] >= 0 ? '> ' : '';
    lines.push(
      prefix + state.getLines(i, i + 1, i < tag ? 0 : state.blkIndent, false)
    );
  }
  /** @type {Token[]} */
  const blocks = [];
  state.md.block.parse(
    lines.join('\n'),
    state.md,
    { skipDetails: true },
    blocks
  );
  const protectedLines = new Set();
  for (const token of blocks) {
    if (token.type === 'inline' && token.map && token.map[1] > tag - line) {
      const spans = codeSpanTags(state, line + token.map[0], token.content);
      for (const span of spans) {
        protectedLines.add(span);
      }
    }
  }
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
  if (state.parentType !== 'paragraph' && state.parentType !== 'blockquote') {
    return false;
  }
  const { line, blkIndent, level } = state;
  const quote = state.parentType === 'blockquote';
  const key = `${state.parentType}:${line}:${end}:${blkIndent}:${level}`;
  if (state.detailsSpan?.key !== key) {
    if (
      !state.src.slice(state.bMarks[line], state.bMarks[start]).includes('`')
    ) {
      return false;
    }
    const lines = quote
      ? quoteSpanTags(state, start, end)
      : codeSpanTags(state, line, paragraphSource(state, end));
    state.detailsSpan = { key, lines };
  }
  return state.detailsSpan.lines.has(start);
};

/**
 * @param {number} indent - Indentation relative to the disclosure container
 * @returns {boolean} Whether a disclosure tag can occur here
 */
const validDetailsIndent = indent => indent >= 0 && indent < 4;

/**
 * Reads a summary on its own line inside the current container.
 * @param {any} state - Parser block state
 * @param {number} line - Candidate summary line
 * @param {number} end - Container boundary
 * @returns {string[]} Summary match, with a capture for Markdown summaries
 */
const summaryAt = (state, line, end) => {
  if (
    line >= end ||
    !validDetailsIndent(state.sCount[line] - state.blkIndent)
  ) {
    return [];
  }
  const source = blockLine(state, line);
  return (
    SUMMARY.exec(source) ??
    (state.env.htmlDetails ? HTML_SUMMARY.exec(source) : null) ??
    []
  );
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
  if (!validDetailsIndent(indent)) {
    return false;
  }
  const tag = detailsTag(state, blockLine(state, start));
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
  boundary.close = tag === 'close' ? start : -1;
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
    env: { htmlDetails: state.env.htmlDetails },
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
 * Recognizes Markdown disclosures and, in reports, raw HTML disclosures.
 * @param {any} state - Parser block state
 * @param {number} start - Opening line
 * @param {number} end - Container boundary
 * @param {boolean} silent - Whether the parser is probing for a block
 * @returns {boolean} Whether a complete details block was recognized
 */
export const detailsRule = (state, start, end, silent) => {
  if (state.env.skipDetails) {
    return false;
  }
  if (state.detailsBoundary) {
    return detailsBoundaryRule(state, start, end, silent);
  }
  const indent = state.sCount[start] - state.blkIndent;
  if (!validDetailsIndent(indent)) {
    return false;
  }
  const opening = blockLine(state, start);
  if (
    detailsTag(state, opening) !== 'open' ||
    state.level >= state.md.options.maxNesting
  ) {
    return false;
  }
  const [summary, title] = summaryAt(state, start + 1, end);
  const markdownDetails = DETAILS_TAG.test(opening) && title !== undefined;
  if (
    (!markdownDetails && !state.env.htmlDetails) ||
    (silent && inCodeSpan(state, start, end))
  ) {
    return false;
  }
  const body = start + (summary ? 2 : 1);
  const close = findDetailsClose(state, body, end);
  if (close === -1) {
    return false;
  }
  if (!silent) {
    if (!markdownDetails) {
      // Keep raw details opaque while letting the report resume at the close.
      const token = state.push('html_block', '', 0);
      token.map = [start, close + 1];
      token.content = state.getLines(start, close + 1, state.blkIndent, true);
      state.line = close + 1;
      return true;
    }
    state.push('details_open', 'details', 1);
    state.push('summary_open', 'summary', 1);
    const token = state.push('inline', '', 0);
    token.content = title;
    token.children = [];
    state.push('summary_close', 'summary', -1);
    const lineMax = state.lineMax;
    state.lineMax = close;
    state.md.block.tokenize(state, body, close);
    state.lineMax = lineMax;
    state.push('details_close', 'details', -1);
    state.line = close + 1;
  }
  return true;
};

/**
 * Shows what nests deeper than the preview allows as paragraphs, markers
 * included. Markdown-it would drop it, and after a list also the rest of the
 * document. It runs before the containers, of which a list opens two levels.
 * @param {any} state - Parser block state
 * @param {number} start - First line
 * @param {number} end - Container boundary
 * @returns {boolean} Whether the line became part of a paragraph
 */
export const deepestRule = (state, start, end) => {
  const { block, options } = state.md;
  if (state.level < options.maxNesting - 2) {
    return false;
  }
  const paragraph = block.ruler.getRules('').at(-1);
  paragraph(state, start, end);
  // A tight list unwraps its paragraphs, which would join these lines.
  state.tokens.at(-3).type = 'deepest_open';
  return true;
};

/**
 * Reads an inline footnote in place of the plugin's rule, which saves it only
 * after the footnotes in its text: the first one gets the same number and its
 * text is lost. After the limit they stay text: placing tens of thousands
 * freezes the page.
 * @param {any} state - Parser inline state
 * @param {boolean} silent - Whether the parser is probing for a footnote
 * @returns {boolean} Whether a complete footnote was recognized
 */
export const footnoteInlineRule = (state, silent) => {
  const { env, md, pos, posMax, src } = state;
  const count = env.footnotes?.list?.length ?? 0;
  if (
    !src.startsWith('^[', pos) ||
    count >= MARKDOWN_LIMITS.maxInlineFootnotes
  ) {
    return false;
  }
  const end = md.helpers.parseLinkLabel(state, pos + 1);
  if (end < 0) {
    return false;
  }
  if (!silent) {
    const content = src.slice(pos + 2, end);
    /** @type {Token[]} */
    const tokens = [];
    env.footnotes ??= {};
    env.footnotes.list ??= [];
    const id = env.footnotes.list.push({ content, tokens }) - 1;
    md.inline.parse(content, md, env, tokens);
    state.push('footnote_ref', '', 0).meta = { id };
  }
  state.pos = end + 1;
  state.posMax = posMax;
  return true;
};

/**
 * Moves footnote definitions out of the ones they are written in. The plugin
 * reads one at a time and loses the text before a nested one.
 * @param {any} state - Parser core state
 */
export const footnoteDefinitionsRule = state => {
  /** @type {Token[][]} */
  const open = [[]];
  /** @type {(Token[] | undefined)[]} */
  const closed = [];
  for (const token of state.tokens) {
    if (token.type === 'footnote_reference_open') {
      open.push([]);
    }
    open.at(-1)?.push(token);
    if (token.type === 'footnote_reference_close') {
      closed.push(open.pop());
    }
  }
  state.tokens = [...open, ...closed].flat();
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
