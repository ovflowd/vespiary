import { hash } from 'node:crypto';

import { collapseWhitespace, truncate } from '#core/text.mjs';
import { parseResetsAt } from '#providers/limits.mjs';

import { LIVE_LINES, MAX_LINE, NOTICE_LINES } from './constants.mjs';

/** @import { PaneHints, UsageLimit } from '#providers/types.d.ts' */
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
 * What the agent's terminal shows: busy (a spinner), ready (its prompt), a
 * dialog waiting for an answer, or a usage-limit notice as its newest reply.
 *
 * @param {string} text - A `capture-pane` snapshot
 * @param {PaneHints} hints - The provider's patterns
 * @param {number} [now] - The current time, to read the notice's reset
 * @returns {PaneView} What the pane shows
 */
export const classifyPane = (text, hints, now = Date.now()) => {
  const tail = liveTail(text);

  return {
    busy: matchesAny(hints.busy, tail),
    ready: matchesAny(hints.ready, tail),
    dialog: matchesAny(hints.dialog, tail),
    limited: limitNotice(text, hints, now),
  };
};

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
