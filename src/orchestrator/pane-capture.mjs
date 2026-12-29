import { hash } from 'node:crypto';

import { collapseWhitespace } from '#core/text.mjs';
import { parseResetsAt } from '#providers/limits.mjs';
import { maskPane } from '#web/lib/pane-lines.mjs';

import {
  matchesAny,
  usageNoticeRows,
  visibleTranscript,
  withoutCode,
} from './composer.mjs';
import { NOTICE_LINES } from './constants.mjs';

/** @import { Tmux } from './types.d.ts' */
/** @import { PaneHints, UsageLimit } from '#providers/types.d.ts' */

/**
 * @param {string[]} lines - Transcript above the composer
 * @param {PaneHints} hints - Provider markers
 * @param {string[]} [visible] - Rows eligible to contain a prompt marker
 * @returns {string[]} Reply rows after the newest user turn, or an empty list.
 */
export const newestReply = (lines, hints, visible = lines) => {
  const turn = visible.findLastIndex(line => matchesAny(hints.prompt, line));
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
export const limitNotice = (lines, hints, now) => {
  if (hints.limited.length === 0) {
    return null;
  }

  return replyLimitNotice(
    newestReply(lines, hints, visibleTranscript(lines, hints)),
    hints,
    now
  );
};

/**
 * @param {string[]} rows - Reply after a known submission boundary
 * @param {PaneHints} hints - Provider markers
 * @param {number} now - The current time, to read a reset without a date
 * @returns {UsageLimit | null} The notice ending this reply, if any
 */
export const replyLimitNotice = (rows, hints, now) => {
  const reply = withoutCode(rows, { open: true });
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

  const notice = collapseWhitespace(
    usageNoticeRows(reply, at)
      .slice(0, NOTICE_LINES)
      .join(' ')
      .replace(/^\s*\W+\s*/u, '')
  );

  return { text: notice, resetsAt: parseResetsAt(notice, now) };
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
 * @param {Tmux} tmux - Live terminal
 * @param {number} lines - Requested history
 * @param {boolean} [ansi] - Keep terminal colours
 * @returns {Promise<string>} Snapshot safe for storage or delivery
 */
export const maskedCapture = async (tmux, lines, ansi) => {
  const text = await tmux.capture({ lines, ansi });
  return maskPane(text);
};
