import { hash } from 'node:crypto';

import { collapseWhitespace, truncate } from '#core/text.mjs';
import { parseResetsAt } from '#providers/limits.mjs';
import { maskPane } from '#web/lib/pane-lines.mjs';
import { terminalRows } from '#web/lib/terminal.mjs';

import { boxText, inputBox, matchesTurn, PROMPT_PREFIX } from './composer.mjs';
import {
  LIVE_LINES,
  MAX_LINE,
  NOTICE_LINES,
  PANE_LINES,
} from './constants.mjs';
import { matchesAny, namedPrompt, selectPrompt } from './pane-prompts.mjs';
export { describePrompt } from './pane-prompts.mjs';
export { submittedLine } from './composer.mjs';

/**
 * @import {
 *   PaneHints,
 *   PromptHint,
 *   SetupScreen,
 *   UsageLimit,
 * } from '#providers/types.d.ts'
 */
/** @import { PaneView } from './types.d.ts' */

/**
 * The bottom of a pane snapshot, where a live dialog or spinner is.
 *
 * @param {string} text - A `capture-pane` snapshot
 * @returns {string} Its last lines
 */
const liveTail = text =>
  text.trimEnd().split('\n').slice(-LIVE_LINES).join('\n');

/**
 * The lines of the reply to the newest prompt the CLI answered, to the end of
 * the pane. A prompt with no reply after it is text in the input box, not one
 * it took. Without any answered prompt in sight, from the first reply.
 *
 * @param {string[]} lines - The pane's lines
 * @param {PaneHints} hints - The provider's patterns
 * @returns {string[]} The reply's lines, or none
 */
const newestReply = (lines, hints) => {
  /**
   * The first reply line after a line.
   *
   * @param {number} after - The line's index
   * @returns {number} The reply's index, or -1
   */
  const replyAfter = after =>
    lines.findIndex(
      (line, index) => index > after && matchesAny(hints.reply, line)
    );

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    if (!matchesAny(hints.prompt, line)) {
      continue;
    }

    const reply = replyAfter(index);
    if (reply !== -1) {
      return lines.slice(reply);
    }
  }

  const first = replyAfter(-1);

  return first === -1 ? [] : lines.slice(first);
};

/**
 * A usage-limit notice the CLI gave as the last part of its reply to the newest
 * prompt it took. One left in the scrollback above a newer prompt, one the
 * agent went on past, and a prompt that only quotes the words do not count.
 *
 * @param {string} text - A `capture-pane` snapshot
 * @param {PaneHints} hints - The provider's patterns
 * @param {number} now - The current time, to read a reset without a date
 * @returns {UsageLimit | null} The notice and its reset, or null
 */
const limitNotice = (text, hints, now) => {
  if (hints.limited.length === 0) {
    return null;
  }

  const reply = newestReply(text.trimEnd().split('\n'), hints);
  const at = reply.findLastIndex(line => matchesAny(hints.limited, line));
  if (at === -1) {
    return null;
  }

  const after = reply.slice(at + 1);
  if (after.some(line => matchesAny(hints.reply, line))) {
    return null;
  }

  const blank = after.findIndex(line => line.trim() === '');
  const notice = collapseWhitespace(
    [reply[at], ...after.slice(0, blank === -1 ? undefined : blank)]
      .slice(0, NOTICE_LINES)
      .join(' ')
      .replace(/^\s*\W+\s*/u, '')
  );

  return { text: notice, resetsAt: parseResetsAt(notice, now) };
};

/**
 * The sign-in or first-run screen the live tail shows, if any. Sign-in wins:
 * nothing after it works until someone signs in. None shows while the CLI's
 * own input prompt is live: a screen replaces it, so text that reads like one
 * above a live prompt is a reply quoting it, and treating it as a screen would
 * stop every keypress until a human intervened. A permission dialog hides the
 * prompt too, and no sign-in screen reads as one, so sign-in text beside a
 * dialog is a reply quoting it: the dialog wins, keeping its alert and never
 * restarting under a pending approval. First-run screens can read as dialogs
 * (the trust question's numbered Yes), so they still count, and so does a
 * named prompt that is a first-run screen (the theme picker).
 *
 * @param {PaneHints} hints - The provider's patterns
 * @param {string} tail - The live tail
 * @param {{ ready: boolean, dialog: boolean, known: PromptHint | null }} view
 * - Whether the CLI's input prompt and a dialog show, and the named prompt
 * @returns {SetupScreen | null} The screen, or null
 */
const setupScreen = (hints, tail, { ready, dialog, known }) => {
  if (ready) {
    return null;
  }

  if (!dialog && matchesAny(hints.login, tail)) {
    return 'login';
  }

  if (matchesAny(hints.setup, tail)) {
    return 'setup';
  }

  return known?.screen ?? null;
};

/**
 * What the agent's terminal shows: busy (a spinner), ready (its prompt), a
 * dialog waiting for an answer, a sign-in or first-run screen, a select
 * prompt, or a usage-limit notice as its newest reply. A select prompt is
 * never busy, though its "esc to cancel" reads like a spinner's hint.
 *
 * @param {string} text - A `capture-pane` snapshot
 * @param {PaneHints} hints - The provider's patterns
 * @param {number} [now] - The current time, to read the notice's reset
 * @returns {PaneView} What the pane shows
 */
export const classifyPane = (text, hints, now = Date.now()) => {
  const tail = liveTail(text);
  const ready = matchesAny(hints.ready, tail);
  const dialog = matchesAny(hints.dialog, tail);
  const known = namedPrompt(hints, tail, ready);
  const screen = setupScreen(hints, tail, { ready, dialog, known });
  const prompt = ready
    ? null
    : selectPrompt(hints, tail, { dialog, screen, known });
  // The cancel hint on a quoted select menu above a live prompt is not a spinner.
  const activityTail = ready
    ? tail.replaceAll(/enter to confirm · esc to cancel/giu, '')
    : tail;
  // A named offer's own options can read as a dialog (the renderer offer's
  // "❯ 1. Yes, try it"); it is the prompt, not a confirmation dialog.
  const offer = known !== null && known.screen === undefined;

  return {
    busy: prompt === null && matchesAny(hints.busy, activityTail),
    ready,
    dialog: dialog && !offer,
    screen,
    limited: limitNotice(text, hints, now),
    prompt,
  };
};

/**
 * Whether typing must wait: a keypress would answer a dialog, a sign-in or
 * first-run screen, or a select prompt.
 *
 * @param {PaneView} view - What the pane shows
 * @returns {boolean} True when nothing may be typed
 */
export const blocksTyping = view =>
  view.busy || view.dialog || view.screen !== null || view.prompt !== null;

/**
 * Fingerprint of what the pane shows, without any whitespace: a resized pane
 * re-wraps lines (even inside words), which must not count as activity.
 *
 * @param {string} text - A `capture-pane` snapshot
 * @returns {string} A short hash
 */
export const paneSignature = text =>
  hash('sha1', text.replaceAll(/\s+/g, ''), 'hex').slice(0, 16);

/**
 * A snapshot as people read it: `capture-pane -J` keeps trailing spaces and
 * the empty rows below the cursor, which would make every line as wide as the
 * pane and push the latest output up from the bottom of a viewer.
 *
 * @param {string} text - A `capture-pane` snapshot
 * @returns {string} The lines without trailing whitespace or blank lines at
 * the end
 */
export const viewableCapture = text =>
  text
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .trimEnd();

/**
 * Text that is safe to paste into a TUI as one bracketed paste: line breaks
 * and tabs kept (as `\n`), every other control character dropped, since an
 * escape sequence could end the paste early.
 *
 * @param {string} text - Any text
 * @returns {string} The text, trimmed
 */
export const pasteableText = text =>
  text
    .replaceAll(/\r\n?|[\u2028\u2029]/gu, '\n')
    .replaceAll(/[^\P{Cc}\n\t]/gu, '')
    .trim();

/**
 * One line that is safe to type into a TUI: no control characters (a newline
 * would press Enter early), collapsed whitespace, bounded length.
 *
 * @param {string} text - Any text
 * @param {number} [max] - The longest result
 * @returns {string} The line, cut with … when longer
 */
export const typeableLine = (text, max = MAX_LINE) =>
  truncate(
    collapseWhitespace(text.replaceAll(/[\p{Cc}\u2028\u2029]+/gu, ' ')),
    max
  );

/**
 * @param {import('./types.d.ts').Tmux} tmux - Live terminal
 * @param {number} lines - Requested history
 * @param {boolean} [ansi] - Keep terminal colours
 * @returns {Promise<string>} Snapshot safe for storage or delivery
 */
export const maskedCapture = async (tmux, lines, ansi) => {
  const text = await tmux.capture({ lines, ansi });
  return maskPane(text);
};

/**
 * The terminal decoder maps bright black to #999999 and indexed and true
 * colour greys to RGB. Keep light foregrounds used for ordinary text.
 * @param {string | undefined} fg - Decoded foreground
 */
const mutedGrey = fg => {
  if (fg === '#999999') {
    return true;
  }
  const grey = /^rgb\((\d+) \1 \1\)$/u.exec(fg ?? '');
  return grey !== null && Number(grey[1]) > 0 && Number(grey[1]) <= 188;
};

/**
 * Claude renders a suggestion inside an empty prompt. Ignore it only if
 * every visible character after the marker is dim, keeping mixed drafts
 * intact for exact comparison before Enter or Ctrl-U.
 * @param {string} capture - Styled tmux snapshot
 * @param {PaneHints} [hints] - Provider patterns for screens that block typing
 * @returns {{text:string,ghost:boolean}} Plain pane and suggestion evidence
 */
export const decodeInput = (capture, hints) => {
  if (!capture.includes('\x1b')) {
    return { text: capture, ghost: false };
  }
  const rows = terminalRows(capture.split('\n'));
  const lines = rows.map(row => row.runs.map(run => run.text).join(''));
  const box = inputBox(lines);
  const plain = lines.join('\n');
  if (!box) {
    return { text: plain, ghost: false };
  }
  const { start, end } = box;
  const prefix = lines[start].match(PROMPT_PREFIX)?.[0] ?? '';
  let skip = prefix.length;
  for (const { runs } of rows.slice(start, end)) {
    for (const { text, ink } of runs) {
      const content = text.slice(skip);
      skip = Math.max(0, skip - text.length);
      if (content.trim() && !ink.dim && !mutedGrey(ink.fg)) {
        return { text: plain, ghost: false };
      }
    }
  }
  // A dim menu selection can use the same marker as the input box.
  if (hints && blocksTyping(classifyPane(plain, hints))) {
    return { text: plain, ghost: false };
  }
  const removed = lines.splice(start, end - start, prefix);
  const ghost = Boolean(removed.join('').slice(prefix.length).trim());
  return { text: lines.join('\n'), ghost };
};

/**
 * @param {import('./types.d.ts').Tmux} tmux - Live terminal
 * @param {PaneHints} hints - Provider patterns
 * @returns {Promise<string>} The pane with suggestions removed
 */
export const captureInput = async (tmux, hints) => {
  const capture = await tmux.capture({ lines: PANE_LINES, ansi: true });
  return decodeInput(capture, hints).text;
};

/**
 * @param {string} pane - Captured terminal
 * @returns {string | null} Live input, or null during a redraw
 */
export const promptInput = pane => {
  const lines = decodeInput(pane).text.split('\n');
  const box = inputBox(lines);
  return box ? boxText(lines, box) : null;
};

/** @param {string} pane - Snapshot including the input box */
export const emptyPrompt = pane => promptInput(pane) === '';

/**
 * @param {string} pane - Captured terminal
 * @param {string} text - Literal line just typed
 */
export const typedLine = (pane, text) =>
  matchesTurn(promptInput(pane) ?? '', text);

/**
 * A bracketed paste may be collapsed to a single provider chip.
 * @param {string} input - Complete composer contents
 */
export const pasteChip = input =>
  /^\[Pasted (?:text(?: #\d+)?(?: \+?\d+ lines?)?|Content \d+ chars)\]$/u.test(
    input
  );
