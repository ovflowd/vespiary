import { collapseWhitespace, cutText } from '#core/text.mjs';

import { matchesAny } from './composer.mjs';

/** @import { PaneHints, PromptHint, SetupScreen } from '#providers/types.d.ts' */
/** @import { PanePrompt } from './types.d.ts' */

/**
 * The sign-in or first-run screen the live tail shows, if any. Sign-in wins:
 * nothing after it works until someone signs in. None shows while the CLI's
 * own input prompt is live, unless the CLI itself says beside it that it is
 * signed out: a screen replaces it, so text that reads like one above a live
 * prompt is a reply quoting it, and treating it as a screen would stop every
 * keypress until a human intervened. A permission dialog hides the
 * prompt too, and no sign-in screen reads as one, so sign-in text beside a
 * dialog is a reply quoting it: the dialog wins, keeping its alert and never
 * restarting under a pending approval. First-run screens can read as dialogs
 * (the trust question's numbered Yes), so they still count, and so does a
 * named prompt that is a first-run screen (the theme picker).
 *
 * @param {PaneHints} hints - The provider's patterns
 * @param {string} tail - The live tail
 * @param {{ ready: boolean, dialog: boolean, signedOut: boolean, known: PromptHint | null }} view
 * - Whether the CLI's input prompt, a dialog and a signed-out notice show, and
 * the named prompt
 * @returns {SetupScreen | null} The screen, or null
 */
export const setupScreen = (
  hints,
  tail,
  { ready, dialog, signedOut, known }
) => {
  if (ready) {
    return signedOut ? 'login' : null;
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
export const selectPrompt = (hints, tail, { dialog, screen, known }) => {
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
export const namedPrompt = (hints, tail, ready) => {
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
  const where = 'the terminal view has the whole prompt';
  const named = cutText(collapseWhitespace(title), PROMPT_TEXT_MAX, { where });
  const listed = cutText(
    collapseWhitespace(options.join(' / ')),
    PROMPT_TEXT_MAX,
    { where }
  );

  return listed ? `"${named}" (options: ${listed})` : `"${named}"`;
};
