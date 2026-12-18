/** @import { MdInline, MdScan } from './types.d.ts' */

/**
 * Nesting deeper than this (quotes, lists, emphasis) stays literal text, so a
 * hostile `>>>>…` cannot exhaust the stack.
 */
export const MAX_DEPTH = 8;

/** Longest link text and address looked at, to bound the work per `[`. */
const MAX_LINK_TEXT = 1000;
const MAX_LINK_DEST = 2048;

const ESCAPABLE = /^[!-/:-@[-`{-~]$/;
const BARE_URL = /https?:\/\/[^\s<>]+/iy;
const AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/iy;
const LINK_DEST =
  /^[ \t]*(?:<([^<>\n]*)>|((?:[^\s()\\]|\\.|\((?:[^\s()\\]|\\.)*\))*))(?:[ \t]+(?:"[^"]*"|'[^']*'))?[ \t]*\)/;
const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * The address a link may point at, or null. Only web pages, e-mail and the
 * dashboard's own pages (`#/jobs/…`) pass; anything a browser could run,
 * anything with whitespace or control characters in it, and web addresses
 * with a user name or password (`https://github.com@evil.example`, a phishing
 * trick) do not.
 *
 * @param {string} raw - The address as written
 * @returns {string | null} The address to use, or null to show plain text
 */
export const safeHref = raw => {
  const href = raw.trim();
  const control = [...href].some(char => {
    const code = char.charCodeAt(0);

    return code < 32 || code === 127;
  });
  if (href === '' || control || /\s/.test(href)) {
    return null;
  }

  if (href.startsWith('#/')) {
    return href;
  }

  if (!/^(?:https?:\/\/|mailto:)/i.test(href) || !URL.canParse(href)) {
    return null;
  }

  const url = new URL(href);
  if (url.username !== '' || url.password !== '') {
    return null;
  }

  return ['http:', 'https:', 'mailto:'].includes(url.protocol)
    ? url.href
    : null;
};

/**
 * The length of the run of one character starting at an index.
 *
 * @param {string} text - The text
 * @param {number} index - Where the run starts
 * @returns {number} How many times the character repeats
 */
const runLength = (text, index) => {
  let end = index;
  while (text[end] === text[index]) {
    end += 1;
  }

  return end - index;
};

/**
 * Moves the pending text into the output.
 *
 * @param {MdScan} scan - The parse
 */
const flush = scan => {
  if (scan.buffer) {
    scan.out.push(scan.buffer);
    scan.buffer = '';
  }
};

/**
 * Where the code span opened by the backtick run at `start` closes. A run
 * without partner is remembered, so text full of stray backticks does not
 * rescan to the end for each one.
 *
 * @param {MdScan} scan - The parse
 * @param {number} start - The opening run
 * @returns {number} The closing run's index, or -1
 */
const codeClose = (scan, start) => {
  const { text, unmatched } = scan;
  const length = runLength(text, start);
  const key = `\`${length}`;
  if ((unmatched.get(key) ?? Infinity) <= start) {
    return -1;
  }

  let at = text.indexOf('`', start + length);
  while (at !== -1) {
    const run = runLength(text, at);
    if (run === length) {
      return at;
    }

    at = text.indexOf('`', at + run);
  }

  unmatched.set(key, start);

  return -1;
};

/**
 * Whether the delimiter run at `at` can close emphasis opened at `start`.
 *
 * @param {string} text - The text
 * @param {{ at: number, run: number, start: number, size: number }} span - The
 * run, its length, the opener and the delimiter length
 * @returns {boolean} True when it closes
 */
const closes = (text, { at, run, start, size }) => {
  const char = text[at];
  const after = text[at + run] ?? ' ';

  return (
    run >= size &&
    at + run - size > start + size &&
    !/\s/.test(text[at - 1] ?? ' ') &&
    (char !== '_' || !WORD_CHAR.test(after))
  );
};

/**
 * Where the emphasis opened at `start` closes, or -1. Code spans and escapes
 * are skipped while looking, and a delimiter without partner is remembered.
 *
 * @param {MdScan} scan - The parse
 * @param {number} start - The opening delimiter
 * @param {number} size - Delimiter length
 * @returns {number} The closing delimiter's index, or -1
 */
const emphasisClose = (scan, start, size) => {
  const { text, unmatched } = scan;
  const char = text[start];
  const key = `${char}${size}`;
  if ((unmatched.get(key) ?? Infinity) <= start) {
    return -1;
  }

  let at = start + size;
  while (at < text.length) {
    const current = text[at];
    const run = runLength(text, at);
    if (current === '\\') {
      at += 2;
    } else if (current === '`') {
      const close = codeClose(scan, at);
      at = close === -1 ? at + run : close + run;
    } else if (current === char && closes(text, { at, run, start, size })) {
      return at + run - size;
    } else {
      at += current === char ? run : 1;
    }
  }

  unmatched.set(key, start);

  return -1;
};

/** The last text whose brackets were matched, and the matches. */
let matched = { text: '', close: new Int32Array(0) };

/**
 * Matches every `[` of `text` with its `]` in one pass, skipping escaped
 * characters. Scanning forward from each `[` instead is quadratic on a run of
 * unclosed brackets.
 *
 * @param {string} text - The text
 * @returns {Int32Array} For each index holding a `[`, the index of its `]`,
 * else -1
 */
const matchBrackets = text => {
  if (matched.text === text) {
    return matched.close;
  }

  const close = new Int32Array(text.length).fill(-1);
  /** @type {number[]} */
  const open = [];
  for (let at = 0; at < text.length; at += 1) {
    if (text[at] === '\\') {
      at += 1;
    } else if (text[at] === '[') {
      open.push(at);
    } else if (text[at] === ']' && open.length > 0) {
      close[/** @type {number} */ (open.pop())] = at;
    }
  }

  matched = { text, close };

  return close;
};

/**
 * The `]` closing the link text opened at `start`, or -1.
 *
 * @param {string} text - The text
 * @param {number} start - The `[`
 * @returns {number} The index of the `]`, or -1
 */
const bracketClose = (text, start) => {
  const at = matchBrackets(text)[start] ?? -1;

  return at !== -1 && at < start + MAX_LINK_TEXT ? at : -1;
};

/**
 * The `[text](address "title")` starting at `start`, or null.
 *
 * @param {string} text - The text
 * @param {number} start - The `[`
 * @returns {{ label: string, href: string, end: number } | null} The link
 * text, the address with escapes resolved, and the index after the link
 */
const linkAt = (text, start) => {
  const close = bracketClose(text, start);
  if (close === -1 || text[close + 1] !== '(') {
    return null;
  }

  const match = LINK_DEST.exec(
    text.slice(close + 2, close + 2 + MAX_LINK_DEST)
  );
  if (!match) {
    return null;
  }

  return {
    label: text.slice(start + 1, close),
    href: (match[1] ?? match[2] ?? '').replaceAll(/\\([!-/:-@[-`{-~])/g, '$1'),
    end: close + 2 + match[0].length,
  };
};

/**
 * Adds a link, or only its text when the address is not allowed.
 *
 * @param {MdScan} scan - The parse
 * @param {string} raw - The address as written
 * @param {MdInline[]} children - The link text
 */
const pushLink = (scan, raw, children) => {
  const href = safeHref(raw);
  flush(scan);
  if (href) {
    scan.out.push({ type: 'link', href, children });
  } else {
    scan.out.push(...children);
  }
};

/**
 * A backslash: an escaped punctuation character, or a hard line break.
 *
 * @param {MdScan} scan - The parse
 * @param {number} index - The current index
 * @returns {number} The next index, or -1 when this reader does not apply
 */
const readEscape = (scan, index) => {
  const { text } = scan;
  if (text[index] !== '\\') {
    return -1;
  }

  const escaped = text[index + 1] ?? '';
  if (escaped === '\n') {
    return index + 1;
  }

  if (ESCAPABLE.test(escaped)) {
    scan.buffer += escaped;

    return index + 2;
  }

  scan.buffer += '\\';

  return index + 1;
};

/**
 * A line break, which stays one: agents and people format with single
 * newlines, as in chat.
 *
 * @param {MdScan} scan - The parse
 * @param {number} index - The current index
 * @returns {number} The next index, or -1 when this reader does not apply
 */
const readBreak = (scan, index) => {
  if (scan.text[index] !== '\n') {
    return -1;
  }

  scan.buffer = scan.buffer.trimEnd();
  flush(scan);
  scan.out.push({ type: 'break' });

  return index + 1;
};

/**
 * A code span, or its backticks as text when it never closes.
 *
 * @param {MdScan} scan - The parse
 * @param {number} index - The current index
 * @returns {number} The next index, or -1 when this reader does not apply
 */
const readCode = (scan, index) => {
  const { text } = scan;
  if (text[index] !== '`') {
    return -1;
  }

  const length = runLength(text, index);
  const close = codeClose(scan, index);
  if (close === -1) {
    scan.buffer += text.slice(index, index + length);

    return index + length;
  }

  let code = text.slice(index + length, close).replaceAll('\n', ' ');
  if (/^ .*[^ ].* $/.test(code)) {
    code = code.slice(1, -1);
  }

  flush(scan);
  scan.out.push({ type: 'code', text: code });

  return close + length;
};

/**
 * A link, or an image shown as a link to it so the page never fetches it.
 *
 * @param {MdScan} scan - The parse
 * @param {number} index - The current index
 * @returns {number} The next index, or -1 when this reader does not apply
 */
const readLink = (scan, index) => {
  const { text } = scan;
  const image = text[index] === '!' && text[index + 1] === '[';
  if (scan.inLink || (text[index] !== '[' && !image)) {
    return -1;
  }

  const link = linkAt(text, image ? index + 1 : index);
  if (!link) {
    return -1;
  }

  const label = image
    ? [link.label || link.href]
    : parseInline(link.label, scan.depth + 1, true);
  pushLink(scan, link.href, label);

  return link.end;
};

/**
 * A URL in angle brackets, or a bare one at the start of a word. Trailing
 * punctuation and unbalanced `)` stay outside the link, as on GitHub.
 *
 * @param {MdScan} scan - The parse
 * @param {number} index - The current index
 * @returns {number} The next index, or -1 when this reader does not apply
 */
const readUrl = (scan, index) => {
  const { text } = scan;
  if (scan.inLink || WORD_CHAR.test(text[index - 1] ?? '')) {
    return -1;
  }

  AUTOLINK.lastIndex = index;
  const bracketed = AUTOLINK.exec(text);
  if (bracketed) {
    pushLink(scan, bracketed[1], [bracketed[1]]);

    return index + bracketed[0].length;
  }

  BARE_URL.lastIndex = index;
  const bare = BARE_URL.exec(text);
  if (!bare) {
    return -1;
  }

  let url = bare[0].replace(/[.,:;!?'"*_~]+$/, '');
  while (url.endsWith(')') && url.split('(').length < url.split(')').length) {
    url = url.slice(0, -1);
  }

  pushLink(scan, url, [url]);

  return index + url.length;
};

/**
 * Whether the delimiter run at `index` can open emphasis: followed by text,
 * not nested too deeply, and for `_` not inside a word.
 *
 * @param {MdScan} scan - The parse
 * @param {number} index - The run
 * @param {number} run - The run's length
 * @param {number} size - The delimiter length it would open with
 * @returns {boolean} True when it opens
 */
const opens = ({ text, depth }, index, run, size) =>
  run >= size &&
  depth < MAX_DEPTH &&
  !/\s/.test(text[index + size] ?? ' ') &&
  (text[index] !== '_' || !WORD_CHAR.test(text[index - 1] ?? ''));

/**
 * Emphasis (`*`, `_`), strong emphasis (`**`, `__`) or strikethrough (`~~`),
 * or the delimiters as text when they do not pair up. `_` does not work
 * inside words, so snake_case stays as written.
 *
 * @param {MdScan} scan - The parse
 * @param {number} index - The current index
 * @returns {number} The next index, or -1 when this reader does not apply
 */
const readEmphasis = (scan, index) => {
  const { text } = scan;
  const char = text[index];
  if (char !== '*' && char !== '_' && char !== '~') {
    return -1;
  }

  const run = runLength(text, index);
  const size = char === '~' || run >= 2 ? 2 : 1;
  const close = opens(scan, index, run, size)
    ? emphasisClose(scan, index, size)
    : -1;
  if (close === -1) {
    scan.buffer += text.slice(index, index + run);

    return index + run;
  }

  /** @type {'del' | 'strong' | 'em'} */
  let type = size === 2 ? 'strong' : 'em';
  if (char === '~') {
    type = 'del';
  }

  flush(scan);
  scan.out.push({
    type,
    children: parseInline(
      text.slice(index + size, close),
      scan.depth + 1,
      scan.inLink
    ),
  });

  return close + size;
};

const READERS = [
  readEscape,
  readBreak,
  readCode,
  readLink,
  readUrl,
  readEmphasis,
];

/**
 * Runs readers over a text: the first that applies at an index reads there,
 * and a character none reads stays text.
 *
 * @param {MdScan} scan - The parse
 * @param {((scan: MdScan, index: number) => number)[]} readers - The readers
 * @returns {MdInline[]} The inline nodes
 */
const scanWith = (scan, readers) => {
  const { text } = scan;
  let index = 0;
  while (index < text.length) {
    let next = -1;
    for (const read of readers) {
      next = read(scan, index);
      if (next !== -1) {
        break;
      }
    }

    if (next === -1) {
      scan.buffer += text[index];
      next = index + 1;
    }

    index = next;
  }

  flush(scan);

  return scan.out;
};

/**
 * Parses inline Markdown: code spans, emphasis, strikethrough, links,
 * autolinks and line breaks. Raw HTML is not special: it stays text.
 *
 * @param {string} text - The text of one block
 * @param {number} depth - How deeply this text is nested in emphasis or links
 * @param {boolean} [inLink] - Inside a link's text, where links stay text
 * @returns {MdInline[]} The inline nodes
 */
export const parseInline = (text, depth, inLink = false) =>
  scanWith(
    { text, depth, inLink, out: [], buffer: '', unmatched: new Map() },
    READERS
  );

/**
 * Parses code spans only: every other character stays as written, so a
 * line from a server keeps its asterisks, underscores, backslashes and
 * addresses, and never becomes a link.
 *
 * @param {string} text - The line
 * @returns {(string | { type: 'code', text: string })[]} Text and code spans
 */
export const parseCodeSpans = text =>
  /** @type {(string | { type: 'code', text: string })[]} */ (
    scanWith(
      {
        text,
        depth: 0,
        inLink: false,
        out: [],
        buffer: '',
        unmatched: new Map(),
      },
      [readCode]
    )
  );
