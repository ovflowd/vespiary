import { hash } from 'node:crypto';

import { collapseWhitespace, truncate } from '#core/text.mjs';

import { LIVE_LINES, MAX_LINE } from './constants.mjs';

/** @import { PaneHints } from '#providers/types.d.ts' */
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
 * What the agent's terminal shows: busy (a spinner), ready (its prompt), or a
 * dialog waiting for an answer.
 *
 * @param {string} text - A `capture-pane` snapshot
 * @param {PaneHints} hints - The provider's patterns
 * @returns {PaneView} What the pane shows
 */
export const classifyPane = (text, hints) => {
  const tail = liveTail(text);

  return {
    busy: matchesAny(hints.busy, tail),
    ready: matchesAny(hints.ready, tail),
    dialog: matchesAny(hints.dialog, tail),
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
