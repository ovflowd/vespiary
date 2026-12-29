import { CODEX_FRAME, matchesAny, transcriptOf } from './composer.mjs';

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
 * Require the editor to empty, a new matching end in the transcript
 * and its running-turn footer together.
 * @param {PaneHints} hints - OpenCode provider markers
 * @param {string} before - Idle terminal
 * @param {string} after - Terminal after Enter
 * @param {string} text - Submitted payload
 * @returns {boolean} Whether OpenCode took this turn
 */
export const openCodeSubmitted = (hints, before, after, text) => {
  if (
    !/─{10,}\n> *\n─{10,}\n[^\n]*esc interrupt[^\n]*ctrl\+p commands/u.test(
      after
    )
  ) {
    return false;
  }
  const tail = text.trimEnd().split('\n').slice(-3);
  const { lines: rows } = transcriptOf(after, hints);
  const end = rows.findLastIndex(row => /^ *┃ +\S/u.test(row));
  const visible = rows.slice(end + 1 - tail.length, end + 1);
  if (
    visible.length !== tail.length ||
    !visible.every((row, i) => row.trim() === `┃  ${tail[i]}`.trimEnd())
  ) {
    return false;
  }

  // The capture can start partway through scrollback. Align its prefix
  // with the previous transcript and require the latest user block to
  // extend beyond the retained rows, even when an older turn has this tail.
  const { lines: earlier } = transcriptOf(before, hints);
  for (const [start, row] of earlier.entries()) {
    if (
      row === rows[0] &&
      end < earlier.length - start &&
      rows.slice(0, end + 1).every((line, i) => line === earlier[start + i])
    ) {
      return false;
    }
  }
  return true;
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
