import { hash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

import { collapseWhitespace, truncate } from '#core/text.mjs';
import { parseResetsAt } from '#providers/limits.mjs';
import { maskPane } from '#web/lib/pane-lines.mjs';
import { terminalRows } from '#web/lib/terminal.mjs';

import {
  boxText,
  CODEX_FRAME,
  bareCodexStart,
  frameCodexInput,
  inputBox,
  paneHistory,
  matchesAny,
  matchesTurn,
  PROMPT_PREFIX,
  withoutCode,
} from './composer.mjs';
import {
  LIVE_LINES,
  MAX_LINE,
  NOTICE_LINES,
  PANE_LINES,
} from './constants.mjs';

export { submittedLine } from './composer.mjs';

/**
 * @import {
 *   PaneHints,
 *   PromptHint,
 *   SetupScreen,
 *   UsageLimit,
 * } from '#providers/types.d.ts'
 */
/** @import { PanePrompt, PaneView } from './types.d.ts' */

/**
 * The bottom of a pane snapshot, where a live dialog or spinner is.
 *
 * @param {string} text - A `capture-pane` snapshot
 * @returns {string} Its last lines
 */
const liveTail = text =>
  text.trimEnd().split('\n').slice(-LIVE_LINES).join('\n');

/**
 * @param {string[]} lines - Transcript above the composer
 * @param {PaneHints} hints - Provider markers
 */
export const newestReply = (lines, hints) => {
  const turn = lines.findLastIndex(line => matchesAny(hints.prompt, line));
  return turn < 0 ? [] : lines.slice(turn + 1);
};

/**
 * A usage-limit notice the CLI gave as the last part of its reply to the newest
 * prompt it took. One left in the scrollback above a newer prompt, one the
 * agent went on past, and a prompt that only quotes the words do not count.
 *
 * @param {string[]} lines - Transcript above the composer
 * @param {PaneHints} hints - The provider's patterns
 * @param {number} now - The current time, to read a reset without a date
 * @returns {UsageLimit | null} The notice and its reset, or null
 */
const limitNotice = (lines, hints, now) => {
  if (hints.limited.length === 0) {
    return null;
  }

  const reply = newestReply(withoutCode(lines), hints);
  // Claude's indented refusal can be the first response to a prompt.
  // Inside an assistant reply, the same row can be a quoted continuation.
  const at = reply.findLastIndex(
    (line, index) =>
      matchesAny(hints.limited, line) &&
      (/^\S/u.test(line) ||
        !reply
          .slice(0, index)
          .some(row => /^\S/u.test(row) && matchesAny(hints.reply, row)))
  );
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

/** The selected option of a select dialog: `❯`, or `>` before a number. */
const SELECTED_OPTION =
  /^(?:❯\s*(?:(\d+)\.\s+)?|>\s*(\d+)\.\s+)(?:✔\s*)?(\S.*?)$/u;
/** A numbered option, selected or not. */
const NUMBERED_OPTION = /^(?:[❯>]\s*)?(\d+)\.\s+(?:✔\s*)?(\S.*?)$/u;
/** A rule across a dialog, between its preview and its question. */
const RULE = /^[─━═╌-]{3,}$/u;
/** The rule above and below the CLI's input box. */
const INPUT_RULE = /^─{20,}$/u;
const QUESTION = /\?$/u;

/** The lines above a select dialog's options its question is looked for in. */
const TITLE_LINES = 4;

/** The longest title or option list an alert quotes. */
const PROMPT_TEXT_MAX = 200;

/**
 * A line without its indentation, a box's side borders and trailing space.
 *
 * @param {string} line - A line of the tail
 * @returns {string} What it says
 */
const bare = line =>
  line
    .replace(/^\s*[│┃|]?\s*/u, '')
    .replace(/\s*[│┃|]?\s*$/u, '')
    .trim();

/**
 * The numbered options of a select dialog: from its last option 1 up to the
 * selected one, so a numbered list a preview shows above it is not taken for
 * its options.
 *
 * @param {string[]} lines - The live tail's lines, bare
 * @param {number} at - The selected option's line
 * @returns {{ first: number, labels: string[] } | null} Where the options
 * start and their labels, or null with fewer than two
 */
const numberedOptions = (lines, at) => {
  const first = lines.findLastIndex(
    (line, index) => index <= at && NUMBERED_OPTION.exec(line)?.[1] === '1'
  );
  const labels = lines
    .slice(first)
    .flatMap(line => NUMBERED_OPTION.exec(line)?.[2] ?? []);

  return labels.length >= 2 ? { first, labels } : null;
};

/**
 * Whether a line belongs to the block of unnumbered options around the
 * selected one: not blank, not a rule, and, going up, not its question.
 *
 * @param {string | undefined} line - The line, if there is one
 * @param {boolean} up - Going up from the selected option
 * @returns {boolean} True when it is an option
 */
const inOptions = (line, up) =>
  line !== undefined &&
  line !== '' &&
  !RULE.test(line) &&
  !(up && QUESTION.test(line));

/**
 * The unnumbered options of a select dialog: the lines around the selected
 * one. They need a question right above them or the CLI's key help, as the
 * input box shows typed text after a `❯` too.
 *
 * @param {string[]} lines - The live tail's lines, bare
 * @param {number} at - The selected option's line
 * @param {boolean} keyHelp - The tail shows a select dialog's key help
 * @returns {{ first: number, labels: string[] } | null} Where the options
 * start and their labels, or null when they are not a select dialog's
 */
const unnumberedOptions = (lines, at, keyHelp) => {
  let first = at;
  while (inOptions(lines[first - 1], true)) {
    first -= 1;
  }

  let last = at;
  while (inOptions(lines[last + 1], false)) {
    last += 1;
  }

  const above = lines.slice(0, first).findLast(line => line !== '');
  const labels = lines
    .slice(first, last + 1)
    .map(line => line.replace(/^❯\s*(?:✔\s*)?/u, ''));
  if (labels.length < 2 || (above !== undefined && INPUT_RULE.test(above))) {
    return null;
  }

  const asked = above !== undefined && QUESTION.test(above);

  return asked || keyHelp ? { first, labels } : null;
};

/**
 * The options of the select dialog in the live tail, read from its selected
 * one (the last `❯`, or `>` before a number).
 *
 * @param {string[]} lines - The live tail's lines, bare
 * @param {boolean} keyHelp - The tail shows a select dialog's key help
 * @returns {{ first: number, labels: string[] } | null} Where the options
 * start and their labels, or null without a select dialog
 */
const selectOptions = (lines, keyHelp) => {
  const at = lines.findLastIndex(line => SELECTED_OPTION.test(line));
  if (at === -1) {
    return null;
  }

  const match = SELECTED_OPTION.exec(lines[at] ?? '');
  const numbered = Boolean(match?.[1] ?? match?.[2]);

  return numbered
    ? numberedOptions(lines, at)
    : unnumberedOptions(lines, at, keyHelp);
};

/**
 * The select prompt the live tail shows, if any: one the provider names
 * (Claude Code's theme picker, its fullscreen renderer offer), or any other
 * select dialog that is not a permission dialog or a sign-in or first-run
 * screen, which have their own handling. Nothing shows while the CLI's input
 * prompt is live, and no named prompt does while a dialog asking a human
 * shows, since a preview or a question can quote one. Vespiary only reports a
 * prompt: it never answers one.
 *
 * @param {PaneHints} hints - The provider's patterns
 * @param {string} tail - The live tail
 * @param {{ dialog: boolean, screen: SetupScreen | null, known: PromptHint | null }}
 * view - What else the tail shows, and the named prompt
 * @returns {PanePrompt | null} The prompt, or null
 */
const selectPrompt = (hints, tail, { dialog, screen, known }) => {
  if (!hints.select) {
    return null;
  }

  const lines = tail.split('\n').map(bare);
  const options = selectOptions(lines, matchesAny(hints.select, tail));
  const labels = options?.labels ?? [];
  if (known) {
    const listed = labels.length > 0 ? labels : (known.options ?? []);

    return { id: known.id, title: known.title, options: listed };
  }

  if (!options || dialog || screen !== null) {
    return null;
  }

  // Its question, which a line or two of explanation can follow, else the
  // text right above its options.
  const above = lines
    .slice(0, options.first)
    .filter(line => line !== '' && !NUMBERED_OPTION.test(line))
    .slice(-TITLE_LINES);
  const title = above.findLast(line => QUESTION.test(line)) ?? above.at(-1);

  return { id: null, title: title ?? '', options: labels };
};

/**
 * The prompt the provider names that the live tail shows, if any; none while
 * the CLI's input prompt is live or a dialog asking a human shows.
 *
 * @param {PaneHints} hints - The provider's patterns
 * @param {string} tail - The live tail
 * @param {boolean} ready - The CLI's input prompt is live
 * @returns {PromptHint | null} The named prompt, or null
 */
const namedPrompt = (hints, tail, ready) => {
  if (ready || matchesAny(hints.question ?? [], tail)) {
    return null;
  }

  return hints.prompts?.find(prompt => matchesAny(prompt.match, tail)) ?? null;
};

/**
 * A prompt as an alert quotes it: its title and options, each cut short.
 *
 * @param {{ title: string, options: string[] }} prompt - The prompt
 * @returns {string} One line
 */
export const describePrompt = ({ title, options }) => {
  const named = truncate(collapseWhitespace(title), PROMPT_TEXT_MAX);
  const listed = truncate(
    collapseWhitespace(options.join(' / ')),
    PROMPT_TEXT_MAX
  );

  return listed ? `"${named}" (options: ${listed})` : `"${named}"`;
};

/**
 * A live composer puts indented reply continuations in the transcript.
 * Ignore permission questions quoted there while keeping menu controls,
 * spinners and anything below the frame visible.
 * @param {string[]} lines - Pane with editable content removed
 * @param {number} start - Live prompt marker
 * @param {PaneHints} hints - Provider markers
 */
const dialogTail = (lines, start, hints) => {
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
 * @param {number | undefined} start - Live composer marker, when visible
 * @param {PaneHints} hints - Provider markers
 */
const busyTail = (lines, start, hints) => {
  const controls = withoutCode(lines);
  return start === undefined
    ? liveTail(controls.join('\n'))
    : dialogTail(controls, start, hints);
};

/**
 * @param {PaneHints} hints - Provider markers
 * @param {string} tail - Visible controls
 * @param {ReturnType<typeof inputBox>} box - Apparent composer bounds
 */
const readyComposer = (hints, tail, box) =>
  matchesAny(hints.ready, tail) &&
  (hints.composer !== 'codex' || Boolean(box && !box.ambiguous));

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
  const lines = inputPane(text).split('\n');
  const box = inputBox(lines, hints.composer);
  const history = paneHistory(lines, box);
  // A framed prompt separates the transcript from editable content.
  // Keep the marker and status rows so live controls still block typing.
  if (box?.framed) {
    lines.splice(box.start, box.end - box.start, lines[box.start][0]);
  }
  const tail = liveTail(lines.join('\n'));
  const ready = readyComposer(hints, tail, box);
  const transcript =
    box && (box.framed || (ready && lines[box.start].startsWith('›')));
  const dialog = matchesAny(
    hints.dialog,
    transcript ? dialogTail([...lines], box.start, hints) : tail
  );
  const known = namedPrompt(hints, tail, ready);
  const screen = setupScreen(hints, tail, { ready, dialog, known });
  const prompt = ready
    ? null
    : selectPrompt(hints, tail, { dialog, screen, known });
  // The cancel hint on a quoted select menu above a live prompt is not a spinner.
  const controls = busyTail(lines, transcript ? box.start : undefined, hints);
  const activityTail = ready
    ? controls.replaceAll(/enter to confirm · esc to cancel/giu, '')
    : controls;
  // A named offer's own options can read as a dialog (the renderer offer's
  // "❯ 1. Yes, try it"); it is the prompt, not a confirmation dialog.
  const offer = known !== null && known.screen === undefined;

  return {
    busy: prompt === null && matchesAny(hints.busy, activityTail),
    ready,
    dialog: dialog && !offer,
    screen,
    limited: limitNotice(history, hints, now),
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
 * @param {ReturnType<typeof terminalRows>} rows - Candidate prompt rows
 * @param {number} width - Width of the prompt marker
 */
const suggestion = (rows, width) => {
  let skip = width;
  let visible = false;
  for (const { runs } of rows) {
    for (const { text, ink } of runs) {
      const content = text.slice(skip);
      skip = Math.max(0, skip - text.length);
      if (content.trim()) {
        if (!ink.dim && !mutedGrey(ink.fg)) {
          return false;
        }
        visible = true;
      }
    }
  }
  return visible;
};

/**
 * Claude renders a suggestion inside an empty prompt. Ignore it only if
 * every visible character after the marker is dim, keeping mixed drafts
 * intact for exact comparison before Enter or Ctrl-U.
 * @param {string} capture - Styled tmux snapshot
 * @param {PaneHints} [hints] - Provider patterns for screens that block typing
 * @returns {string} Plain pane for the guard and input checks
 */
const inputPane = (capture, hints) => {
  if (!capture.includes('\x1b')) {
    return capture;
  }
  const rows = terminalRows(capture.split('\n'));
  const lines = rows.map(row => row.runs.map(run => run.text).join(''));
  const box = inputBox(lines, hints?.composer);
  const plain = lines.join('\n');
  if (!box || (box.framed && box.ambiguous)) {
    return plain;
  }
  const { end } = box;
  const codex = !box.framed && lines[box.start].startsWith('›');
  const start = codex
    ? lines.findLastIndex(line => line.startsWith('›'))
    : box.start;
  const prefix = lines[start].match(PROMPT_PREFIX)?.[0] ?? '';
  if (!suggestion(rows.slice(start, end), prefix.length)) {
    return plain;
  }
  // The placeholder's styling identifies this row even when a draft
  // could contain the same prompt and reply characters.
  if (codex) {
    lines.splice(start, end - start, CODEX_FRAME, prefix, CODEX_FRAME);
  } else {
    // A dim Claude menu selection can use the same marker as the input box.
    if (!box.framed && hints && blocksTyping(classifyPane(plain, hints))) {
      return plain;
    }
    lines.splice(start, end - start, prefix);
  }
  return lines.join('\n');
};

/**
 * @param {import('./types.d.ts').Tmux} tmux - Live terminal
 * @param {PaneHints} hints - Provider patterns
 */
const captureForInput = async (tmux, hints) => {
  if (hints.composer === 'codex' && tmux.captureWithCursor) {
    return tmux.captureWithCursor();
  }
  const text = await tmux.capture({ lines: PANE_LINES, ansi: true });
  return { text, cursorRow: -1, cursorColumn: -1 };
};

/**
 * When typing replaces a verified blank Codex prompt, its row stays the
 * composer while the retained transcript uniquely identifies its boundary.
 * A pasted second marker must never move this boundary.
 * @param {import('./types.d.ts').Tmux} tmux - Live terminal
 */
export const inputReader = tmux => {
  /** @type {{rows:string[], firstRow?:number} | null} */
  let transcript = null;
  /**
   * @param {PaneHints} hints - Provider patterns
   * @param {boolean} preserveSuggestions - Treat grey placeholders as occupied
   */
  return async (hints, preserveSuggestions = false) => {
    const positioned = await captureForInput(tmux, hints);
    const read = preserveSuggestions ? stripVTControlCharacters : inputPane;
    const pane = read(positioned.text, hints);
    const lines = pane.split('\n');
    const box = inputBox(lines, hints.composer);
    if (!box || !lines[box.start].startsWith('›')) {
      return pane;
    }
    const start = box.framed
      ? box.start - 1
      : bareCodexStart(lines, box, positioned);
    if (start !== null) {
      const { firstRow } = positioned;
      transcript = { rows: lines.slice(0, start), firstRow };
    }
    if (box.framed || !transcript) {
      return pane;
    }
    const framed = frameCodexInput(lines, box, transcript, positioned);
    if (!framed) {
      transcript = null;
    }
    return framed ?? pane;
  };
};

/**
 * @param {string} pane - Captured terminal
 * @param {PaneHints} [hints] - Active provider
 * @returns {string | null} Live input, or null during a redraw
 */
export const promptInput = (pane, hints) => {
  const lines = inputPane(pane, hints).split('\n');
  const box = inputBox(lines, hints?.composer);
  return box && !box.ambiguous ? boxText(lines, box) : null;
};

/**
 * @param {string} pane - Snapshot including the input box
 * @param {PaneHints} [hints] - Active provider
 */
export const emptyPrompt = (pane, hints) => promptInput(pane, hints) === '';

/**
 * @param {string} pane - Captured terminal
 * @param {string} text - Literal line just typed
 * @param {PaneHints} [hints] - Active provider
 */
export const typedLine = (pane, text, hints) =>
  matchesTurn(promptInput(pane, hints) ?? '', text);

/**
 * A bracketed paste may be collapsed to a single provider chip.
 * @param {string} input - Complete composer contents
 * @param {string} text - Payload sent through the paste buffer
 */
export const pasteChip = (input, text) => {
  const chars = /^\[Pasted Content (\d+) chars\]$/u.exec(input);
  if (chars) {
    return Number(chars[1]) === Array.from(text).length;
  }
  const lines = /^\[Pasted text(?: #\d+)? \+?(\d+) lines?\]$/u.exec(input);
  return Boolean(lines && Number(lines[1]) === text.split('\n').length);
};
