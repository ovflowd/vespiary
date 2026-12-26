/**
 * Whether the agent is working. A CLI that says so only with a spinner and a
 * footer hint is read next to its live input box: its replies, tool output and
 * the messages people send can quote both.
 */

import { matchesAny, withoutCode } from './composer.mjs';
import { LIVE_LINES } from './constants.mjs';

/** @import { PaneHints } from '#providers/types.d.ts' */
/** @import { InputBox } from './composer.mjs' */

/** What a CLI hangs under its spinner: a tip, or its todo list. */
const HANGING = /^\s+(?:⎿|[☐☒◻◼✓✔]\s)/u;
const TOP_RULE = /^[─━═]{3}/u;

/**
 * The bottom of a pane snapshot, where a live dialog or spinner is.
 *
 * @param {string} text - A `capture-pane` snapshot
 * @returns {string} Its last lines
 */
export const liveTail = text =>
  text.trimEnd().split('\n').slice(-LIVE_LINES).join('\n');

/**
 * Where the working or done line above an input box can be: the nearest row,
 * past what hangs under it. Only its text tells whether it is one.
 *
 * @param {string[]} lines - The pane's lines
 * @param {number} end - The input box's first line, its rule included
 * @returns {number} The row, or -1
 */
export const statusRow = (lines, end) => {
  let last = end - 1;
  while (last >= 0 && !lines[last].trim()) {
    last -= 1;
  }

  let at = last;
  while (at >= 0 && /^\s+\S/u.test(lines[at])) {
    at -= 1;
  }

  return at === last || HANGING.test(lines[at + 1]) ? at : -1;
};

/**
 * @param {string[]} lines - Terminal rows
 * @param {InputBox} box - Live composer
 * @param {PaneHints} hints - Provider markers
 * @returns {boolean} Whether activity appears in the composer or its footer.
 */
const besideComposer = (lines, box, hints) => {
  const ruled = box.framed || TOP_RULE.test(lines[box.start - 1] ?? '');
  const row = statusRow(lines, ruled ? box.start - 1 : box.start);
  const footer = lines.slice(box.framed ? box.end + 1 : box.end);

  return (
    (row !== -1 && matchesAny(hints.busy, lines[row])) ||
    footer.some(line => matchesAny(hints.busyFooter ?? [], line))
  );
};

/**
 * A live composer puts indented reply continuations in the transcript.
 * Ignore permission questions quoted there while keeping menu controls,
 * spinners and anything below the frame visible.
 * @param {string[]} lines - Pane with editable content removed
 * @param {number} start - Live prompt marker
 * @param {PaneHints} hints - Provider markers
 * @returns {string} The pane tail to scan for an active dialog.
 */
export const dialogTail = (lines, start, hints) => {
  let reply = false;
  for (let i = 0; i < start; i++) {
    if (reply && !lines[i].trim()) {
      continue;
    }
    if (reply && /^ {2,}[^\s❯│┃|]/u.test(lines[i])) {
      lines[i] = '';
    } else {
      reply = matchesAny(hints.reply, lines[i]);
    }
  }
  return liveTail(lines.join('\n'));
};

/**
 * Busy status can appear above a composer or in the footer. The reply's
 * indented continuations and fenced code cannot supply terminal controls.
 * @param {string[]} lines - Pane with editable content removed
 * @param {InputBox | null} box - Apparent composer
 * @param {PaneHints} hints - Provider markers
 * @param {{ ready: boolean, transcript: boolean }} view - Whether the prompt
 * is live and separates the transcript from what is typed
 * @returns {boolean} True while the agent works
 */
export const paneBusy = (lines, box, hints, { ready, transcript }) => {
  if (box && hints.busyFooter && (box.framed || ready)) {
    if (besideComposer(lines, box, hints)) {
      return true;
    }
    if (box.framed) {
      return false;
    }
  }
  const controls = withoutCode(lines);
  const tail =
    box && transcript
      ? dialogTail(controls, box.start, hints)
      : liveTail(controls.join('\n'));
  // The cancel hint on a quoted select menu above a live prompt is not a spinner.
  return matchesAny(
    hints.busy,
    ready ? tail.replaceAll(/enter to confirm · esc to cancel/giu, '') : tail
  );
};
