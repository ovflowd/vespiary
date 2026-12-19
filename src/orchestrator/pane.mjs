import { hash } from 'node:crypto';

import { collapseWhitespace, truncate } from '#core/text.mjs';
import { parseResetsAt } from '#providers/limits.mjs';
import { maskPane } from '#web/lib/pane-lines.mjs';
import { terminalRows } from '#web/lib/terminal.mjs';

import {
  LIVE_LINES,
  MAX_LINE,
  NOTICE_LINES,
  NO_PANE_HINTS,
  PANE_LINES,
} from './constants.mjs';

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
 * Whether any of the patterns matches.
 *
 * @param {RegExp[]} patterns - A provider's pane hints of one kind
 * @param {string} text - The live tail
 * @returns {boolean} True on a match
 */
const matchesAny = (patterns, text) =>
  patterns.some(pattern => {
    pattern.lastIndex = 0;

    return pattern.test(text);
  });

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

/** Standalone decorations next to the live prompt, never arbitrary output. */
const INPUT_DECORATIONS = [
  /^$/u,
  /^[─━═╌]{3,}$/u,
  /^\? for shortcuts(?:\s+\d+% context left)?$/iu,
  /^\d+% context left$/iu,
  /^(?:5h \d+% · )?week \d+%$/u,
  /^⏵⏵ (?:auto mode on|accept edits on|bypass permissions on)(?: \(shift\+tab to cycle\))?$/iu,
  /^(?:tab agents\s+)?ctrl\+p commands$|^tab agents$/iu,
];

/**
 * @param {string} turn - Between two prompt markers
 * @param {string} text - Expected submission
 * @returns {boolean} Whether only the expected text precedes the input frame
 */
const matchesTurn = (turn, text) => {
  const lines = turn.trimEnd().split('\n');
  const expectedLines = text.split('\n').length;
  while (
    lines.length > expectedLines &&
    matchesAny(INPUT_DECORATIONS, lines.at(-1)?.trim() ?? '')
  ) {
    lines.pop();
  }
  const body = lines.join('\n').trimEnd();
  if (expectedLines > 1) {
    return body === text;
  }

  // A soft wrap can replace a space or split a word. Only restore a space
  // where the submitted text has one.
  let joined = '';
  for (const part of body.split(/\n[ \t]*/u)) {
    if (joined && text[joined.length] === ' ') {
      joined += ' ';
    }
    joined += part.trimEnd();
  }
  return joined === text;
};

const PROMPT_PREFIX = /^[ \t]*[>❯›][ \t]?/u;

/**
 * Locate the last prompt and its continuations, excluding the status rows.
 * @param {string[]} lines - Plain terminal rows
 */
const inputBox = lines => {
  const start = lines.findLastIndex(line => PROMPT_PREFIX.test(line));
  if (start < 0) {
    return null;
  }
  let end = lines.length;
  while (
    end > start + 1 &&
    matchesAny(INPUT_DECORATIONS, lines[end - 1].trim())
  ) {
    end -= 1;
  }
  return { start, end };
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
 * @returns {string} Plain pane for the guard and input checks
 */
const inputPane = (capture, hints) => {
  if (!capture.includes('\x1b')) {
    return capture;
  }
  const rows = terminalRows(capture.split('\n'));
  const lines = rows.map(row => row.runs.map(run => run.text).join(''));
  const box = inputBox(lines);
  const plain = lines.join('\n');
  if (!box) {
    return plain;
  }
  const { start, end } = box;
  const prefix = lines[start].match(PROMPT_PREFIX)?.[0] ?? '';
  let skip = prefix.length;
  for (const { runs } of rows.slice(start, end)) {
    for (const { text, ink } of runs) {
      const content = text.slice(skip);
      skip = Math.max(0, skip - text.length);
      if (content.trim() && !ink.dim && !mutedGrey(ink.fg)) {
        return plain;
      }
    }
  }
  // A dim menu selection can use the same marker as the input box.
  if (hints && blocksTyping(classifyPane(plain, hints))) {
    return plain;
  }
  lines.splice(start, end - start, prefix);
  return lines.join('\n');
};

/**
 * @param {import('./types.d.ts').Tmux} tmux - Live terminal
 * @param {PaneHints} hints - Provider patterns
 * @returns {Promise<string>} The pane with suggestions removed
 */
export const captureInput = async (tmux, hints) => {
  const capture = await tmux.capture({ lines: PANE_LINES, ansi: true });
  return inputPane(capture, hints);
};

/**
 * @param {string} pane - Captured terminal
 * @returns {string | null} Live input, or null during a redraw
 */
export const promptInput = pane => {
  const lines = inputPane(pane).split('\n');
  const box = inputBox(lines);
  return box
    ? lines
        .slice(box.start, box.end)
        .join('\n')
        .replace(PROMPT_PREFIX, '')
        .trimEnd()
    : null;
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
 * A draft or an old copy in scrollback is insufficient. Require a new user
 * line followed by another prompt or by provider activity.
 *
 * @param {string} before - Last idle snapshot
 * @param {string} after - Snapshot following Enter
 * @param {string} text - Submitted message or wake
 * @param {PaneHints} [hints] - Provider activity and reply markers
 * @returns {boolean} Whether the pane shows a new submitted turn
 */
export const submittedLine = (before, after, text, hints = NO_PANE_HINTS) => {
  const activity = [...hints.busy, ...hints.reply];
  const expectedLines = text.split('\n').length;
  /** @param {string} pane - Captured turns */
  const turns = pane => {
    const parts = pane.split(/^[ \t]*[>❯›][ \t]?/mu).slice(1);
    const last = parts.length - 1;
    if (emptyPrompt(pane)) {
      parts.pop();
    }
    return parts.map((turn, index) => {
      const lines = turn.split('\n');
      const reply = lines.findIndex(
        (line, i) => i >= expectedLines && matchesAny(activity, line)
      );
      if (reply !== -1) {
        return matchesTurn(lines.slice(0, reply).join('\n'), text);
      }
      return index < last && matchesTurn(turn, text);
    });
  };
  const submitted = turns(after);
  return (
    submitted.at(-1) === true &&
    submitted.filter(Boolean).length > turns(before).filter(Boolean).length
  );
};
