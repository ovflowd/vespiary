/**
 * A CLI whose login expired mid-session keeps its input box, so only what it
 * draws itself around that box tells: a row of its footer, or its notice as
 * the end of the newest turn. Replies, tool output and drafts can quote both.
 */

import { matchesAny } from './composer.mjs';

/** @import { PaneHints } from '#providers/types.d.ts' */
/** @import { InputBox } from './composer.mjs' */

/**
 * @param {string[]} history - Transcript above the composer
 * @param {PaneHints} hints - Provider markers
 * @returns {boolean}
 * Whether the sign-out notice belongs to the newest visible turn.
 */
const noticeEndsTurn = (history, hints) => {
  if (!hints.signedOut) {
    return false;
  }
  const { notice, refusal } = hints.signedOut;
  const at = history.findLastIndex(
    line => line.trim() && !matchesAny(hints.done ?? [], line)
  );
  if (at === -1) {
    return false;
  }
  if (matchesAny(refusal, history[at])) {
    // Further down a turn, the same row is a tool's output.
    const above = history.slice(0, at).findLast(line => line.trim());
    return above !== undefined && matchesAny(hints.prompt, above);
  }
  // The CLI wraps a long notice, and nothing else follows it.
  const start = history.findLastIndex(line => matchesAny(notice, line));
  return (
    start !== -1 &&
    history
      .slice(start + 1, at + 1)
      .every(line => line.trim() && !/^[^\p{L}\p{N}\s]/u.test(line))
  );
};

/**
 * Whether the CLI says next to its live input box that it is signed out.
 * @param {string[]} lines - Pane with editable content removed
 * @param {InputBox | null} box - Live composer
 * @param {string[]} history - Transcript above the composer
 * @param {PaneHints} hints - Provider markers
 * @returns {boolean} Whether the notice is live or tied to the latest turn.
 */
export const showsSignedOut = (lines, box, history, hints) => {
  const { signedOut } = hints;
  if (!signedOut || !box || box.ambiguous) {
    return false;
  }
  if (box.framed) {
    const footer = lines.slice(box.end + 1);
    if (footer.some(line => matchesAny(signedOut.footer, line))) {
      return true;
    }
  }
  return (box.framed || Boolean(box.bare)) && noticeEndsTurn(history, hints);
};
