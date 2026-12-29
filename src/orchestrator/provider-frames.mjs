import {
  boxText,
  CODEX_FRAME,
  inputBox,
  matchesAny,
  transcriptContains,
  transcriptOf,
  withoutWhitespace,
} from './composer.mjs';

/** @import { terminalRows } from '#web/lib/terminal.mjs' */
/** @import { PaneHints } from '#providers/types.d.ts' */
/** @typedef {ReturnType<typeof terminalRows>} Rows */

/**
 * Recent Codex versions draw matching grey rules around a bold prompt
 * marker. Keep all rows inside them, even quotes that resemble a prompt.
 * @param {string[]} lines - Plain terminal rows
 * @param {Rows} rows - Corresponding styled rows
 */
const codexRules = (lines, rows) => {
  const rules = lines.flatMap((line, index) =>
    /^─{12,}$/u.test(line) && rows[index].runs[0]?.ink.fg === 'rgb(128 128 128)'
      ? [index]
      : []
  );
  const bottom = rules.at(-1);
  if (bottom === undefined) {
    return;
  }
  const tops = rules.filter(
    i =>
      i < bottom &&
      lines[i] === lines[bottom] &&
      lines[i + 1].startsWith('›') &&
      rows[i + 1].runs[0]?.ink.bold
  );
  if (tops.length === 1 && lines.length - bottom <= 6) {
    lines[tops[0]] = CODEX_FRAME;
    lines[bottom] = CODEX_FRAME;
  }
};

const BASE = /^( *)╹▀{10,}\s*$/u;

/**
 * OpenCode surrounds the editor with a coloured left edge, padding, a
 * model row and a bottom rule. Only the grey example is a placeholder.
 * @param {string[]} lines - Plain rows
 * @param {Rows} rows - Corresponding styles
 * @param {PaneHints} hints - Active provider
 * @returns {string|null} Framed editor or null for a different layout
 */
const openCodeFrame = (lines, rows, hints) => {
  const base = lines.findLastIndex(line => BASE.test(line));
  const controls = lines[base + 1] ?? '';
  if (
    base < 4 ||
    !controls.includes('ctrl+p commands') ||
    !matchesAny(hints.ready, controls)
  ) {
    return null;
  }
  const edge = `${lines[base].split('╹')[0]}┃`;
  let top = base;
  while (top > 0 && lines[top - 1].startsWith(edge)) {
    top--;
  }
  const body = lines
    .slice(top, base)
    .map(row => row.slice(edge.length).trimEnd());
  const model = body.pop();
  if (
    body.length < 3 ||
    body.shift() ||
    body.pop() ||
    !model?.includes(' · ')
  ) {
    return null;
  }
  const input = body.map(line => line.replace(/^ {2}/u, '')).join('\n');
  const example =
    /^Ask anything… "[^"\n]+"$/u.test(input) &&
    rows[top + 1].runs.some(
      run => run.text === input && run.ink.fg === 'rgb(128 128 128)'
    );
  const border = '─'.repeat(lines[base].trim().length);
  lines.splice(
    top,
    base - top + 1,
    border,
    `> ${example ? '' : input}`,
    border
  );
  return lines.join('\n');
};

/**
 * OpenCode can scroll the start of a large message away immediately.
 * The remaining gutter rows must match the end of the payload. A reply
 * after those rows can identify the turn even when its visible suffix also
 * appears in older scrollback and the running footer is already gone.
 * @param {PaneHints} hints - OpenCode provider markers
 * @param {string} before - Idle terminal
 * @param {string} after - Terminal after Enter
 * @param {string} text - Submitted payload
 * @returns {boolean} Whether OpenCode took this turn
 */
export const openCodeSubmitted = (hints, before, after, text) => {
  const pane = after.split('\n');
  const box = inputBox(pane, hints.composer);
  if (!box?.framed || box.ambiguous || boxText(pane, box)) {
    return false;
  }
  const gutter = /^ *┃(?: {2}|\s*$)/u;
  const { lines: rows } = transcriptOf(after, hints);
  const end = rows.findLastIndex(
    row => gutter.test(row) && row.replace(gutter, '').trim()
  );
  if (end < 0) {
    return false;
  }
  let start = end;
  while (start > 0 && gutter.test(rows[start - 1])) {
    start--;
  }
  const visible = withoutWhitespace(
    rows
      .slice(start, end + 1)
      .map(row => row.replace(gutter, ''))
      .join('\n')
  );
  const tail = withoutWhitespace(
    text.trimEnd().split('\n').slice(-3).join('\n')
  );
  if (
    visible.length < tail.length ||
    !withoutWhitespace(text).endsWith(visible)
  ) {
    return false;
  }

  const reply = rows.findIndex(
    (row, index) => index > end && row.trim() && !gutter.test(row)
  );
  const running = /\besc interrupt\b.*ctrl\+p commands/u.test(
    pane[box.end + 1] ?? ''
  );
  if (reply < 0 && !running) {
    return false;
  }
  // Strip the repeated gutter before comparing so splitting a display row
  // cannot make old scrollback look like a new user turn or reply.
  // The composer ends the comparison when a reply is visible.
  const throughTurn = reply < 0 ? rows.slice(0, end + 1) : rows;
  const { lines: earlier } = transcriptOf(before, hints);
  return !transcriptContains(
    earlier.map(row => row.replace(gutter, '')),
    throughTurn.map(row => row.replace(gutter, ''))
  );
};

/**
 * @param {string[]} lines - Decoded rows, updated for Codex borders
 * @param {Rows} rows - Styles from tmux
 * @param {PaneHints} [hints] - Provider layout
 * @returns {string|null} Complete normalized pane, or null to continue decoding
 */
export const providerFrame = (lines, rows, hints) => {
  if (hints?.composer === 'codex') {
    codexRules(lines, rows);
  } else if (hints && !hints.composer) {
    return openCodeFrame(lines, rows, hints);
  }
  return null;
};
