/**
 * The conversation in a pane snapshot, without the CLI's own chrome: the input
 * box at the bottom, what it shows under the box (status line, mode and
 * shortcut hints, context left) and the spinner or "done" line right above it.
 * Only a chrome block it recognizes as a whole goes; anything else, and any
 * pane with a dialog or a sign-in or first-run screen (someone has to see what
 * it asks), comes back as it was.
 */

import { classifyPane } from './pane.mjs';

/** @import { PaneHints, ProviderAdapter } from '#providers/types.d.ts' */

/**
 * @typedef {object} Chrome
 * @property {(lines: string[], hints: PaneHints) => number} box - Where the
 * input box starts, or -1 when the bottom of the pane is not one
 * @property {RegExp} spinner - The working or done line above the box
 * @property {RegExp} [hint] - A line the CLI hangs under its spinner: a tip,
 * or an item of its todo list
 */

/** The most lines a box may hold, typed input included. */
const MAX_BOX_LINES = 40;

/** The most lines under a box: status lines, hints, command suggestions. */
const MAX_FOOTER_LINES = 15;

/**
 * The input box's lines start at the first column, where a reply never puts a
 * box it quotes: Claude Code indents every line of a reply but the first.
 */
const RULE = /^[─━═]{8,}(?:.{0,60}[─━═]{3,})?\s*$/u;

const PROMPT = /^[❯>›](?:\s|$)/u;

const ROUNDED_TOP = /^╭─+╮\s*$/u;
const ROUNDED_BOTTOM = /^╰─+╯\s*$/u;
const ROUNDED_PROMPT = /^│\s*[❯>›](?:\s|$)/u;

/**
 * Where Claude Code's input box starts: a rule, the prompt and any more lines
 * of typed input, a closing rule, then only its footer, which never holds a
 * reply. Older versions draw the box with rounded corners instead of rules.
 *
 * @param {string[]} lines - The pane's lines, without trailing blank ones
 * @param {PaneHints} hints - Claude Code's patterns
 * @returns {number} The box's first line, or -1
 */
export const claudeBox = (lines, hints) => {
  const footerFrom = Math.max(0, lines.length - 1 - MAX_FOOTER_LINES);
  for (let bottom = lines.length - 1; bottom >= footerFrom; bottom -= 1) {
    const line = lines[bottom] ?? '';
    if (hints.reply.some(reply => reply.test(line))) {
      return -1;
    }

    const rounded = ROUNDED_BOTTOM.test(line);
    if (!rounded && !RULE.test(line)) {
      continue;
    }

    const opens = rounded ? ROUNDED_TOP : RULE;
    const prompt = rounded ? ROUNDED_PROMPT : PROMPT;
    const topFrom = Math.max(0, bottom - MAX_BOX_LINES - 1);
    for (let top = bottom - 2; top >= topFrom; top -= 1) {
      if (opens.test(lines[top] ?? '')) {
        return prompt.test(lines[top + 1] ?? '') ? top : -1;
      }
    }

    return -1;
  }

  return -1;
};

/** A footer line of Codex's composer. */
const CODEX_FOOTER =
  /context left|for shortcuts|⏎ send|esc to interrupt|ctrl \+|⌃|\bto queue\b/iu;

/** A line of Codex's own reply, which never sits below its composer. */
const CODEX_REPLY = /^[•■⚠]/u;

/**
 * Where Codex's composer starts: its last `›` line, followed only by more
 * typed input and a footer that ends the pane.
 *
 * @param {string[]} lines - The pane's lines, without trailing blank ones
 * @returns {number} The composer's first line, or -1
 */
const codexBox = lines => {
  if (!CODEX_FOOTER.test(lines.at(-1) ?? '')) {
    return -1;
  }

  const from = Math.max(0, lines.length - MAX_BOX_LINES - MAX_FOOTER_LINES);
  for (let index = lines.length - 1; index >= from; index -= 1) {
    const line = lines[index] ?? '';
    if (CODEX_REPLY.test(line)) {
      return -1;
    }

    if (/^›(?:\s|$)/u.test(line)) {
      return index;
    }
  }

  return -1;
};

/** @type {Readonly<Record<string, Chrome>>} */
const CHROME = Object.freeze({
  claude: {
    box: claudeBox,
    // "✢ Thinking… (5s · esc to interrupt)", "✶ Running tests… (12s · ↓ 312
    // tokens · esc to interrupt · ctrl+t to hide todos)", "✻ Worked for 1m 5s",
    // "✻ Sautéed for 7s · done 12:25 PM"
    spinner:
      /^[·✢✳✶✻✽*] (?:\S.*… \((?:\d+(?:\.\d+)?[smh](?: \d+[smh])* · [^()]*)?esc to interrupt\b[^()]*\)|\S+ for \d+(?:\.\d+)?[smh](?: \d+[smh])*(?: · done .+)?)\s*$/u,
    hint: /^\s*⎿\s+Tip:|^\s*(?:⎿\s+)?[☐☒◻◼✓✔]\s/u,
  },
  codex: {
    box: codexBox,
    // "• Working (12s • esc to interrupt)", "• Exploring (1m 05s • esc to interrupt)"
    spinner: /^• \S[^()]*\(\d+[smh]\b[^()]*\besc to interrupt\)\s*$/u,
  },
});

/**
 * The index past the last non-blank line before an index.
 *
 * @param {string[]} lines - The pane's lines
 * @param {number} end - Where to look back from
 * @returns {number} The end of the content above
 */
const contentEnd = (lines, end) => {
  let at = end;
  while (at > 0 && (lines[at - 1] ?? '').trim() === '') {
    at -= 1;
  }

  return at;
};

/**
 * A pane snapshot with the CLI's chrome at its bottom cut off, for providers
 * whose chrome is known (Claude Code, Codex). Never drops a line it does not
 * recognize as chrome: an unknown provider, a pane whose bottom does not look
 * like an input box, or one showing a dialog, a setup screen or a select
 * prompt, comes back as it was.
 *
 * @param {string} text - A pane snapshot, as `viewableCapture` returns it
 * @param {{ provider: string, hints: PaneHints }} cli - The pane's provider
 * and its patterns
 * @returns {string} The conversation
 */
export const chatView = (text, { provider, hints }) => {
  const chrome = Object.hasOwn(CHROME, provider) ? CHROME[provider] : undefined;
  if (!chrome) {
    return text;
  }

  const view = classifyPane(text, hints);
  if (view.dialog || view.screen !== null || view.prompt !== null) {
    return text;
  }

  const lines = text.trimEnd().split('\n');
  const box = chrome.box(lines, hints);
  if (box === -1) {
    return text;
  }

  let end = contentEnd(lines, box);
  let above = end;
  while (above > 0 && chrome.hint?.test(lines[above - 1] ?? '')) {
    above -= 1;
  }

  if (above > 0 && chrome.spinner.test(lines[above - 1] ?? '')) {
    end = contentEnd(lines, above - 1);
  }

  return lines.slice(0, end).join('\n');
};

/**
 * The chat view of a pane that a provider drew, or the pane as it was when the
 * provider is not known: none, or one this build has no adapter for.
 *
 * @param {string} text - A pane snapshot
 * @param {string | null} provider - The provider's id
 * @param {(id: string) => ProviderAdapter} getProvider - Looks up its adapter
 * @returns {string} The conversation, or the pane as it was
 */
export const chatViewOf = (text, provider, getProvider) => {
  if (!provider) {
    return text;
  }

  let hints;
  try {
    hints = getProvider(provider).paneHints;
  } catch {
    return text;
  }

  return chatView(text, { provider, hints });
};
