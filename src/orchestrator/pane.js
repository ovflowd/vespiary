import { createHash } from "node:crypto";

/** @typedef {{ busy: RegExp[], ready: RegExp[], dialog: RegExp[] }} PaneHints */

/** Only the bottom of the pane decides: a dialog or spinner that scrolled away is not live any more. */
const LIVE_LINES = 15;

/** @param {string} text */
const liveTail = (text) => text.replace(/\s+$/, "").split("\n").slice(-LIVE_LINES).join("\n");

/**
 * @param {string} text  a `capture-pane` snapshot
 * @param {PaneHints} hints
 */
export function classifyPane(text, hints) {
  const tail = liveTail(text);
  /** @param {RegExp[]} patterns */
  const any = (patterns) =>
    patterns.some((pattern) => {
      pattern.lastIndex = 0;
      return pattern.test(tail);
    });
  return { busy: any(hints.busy), ready: any(hints.ready), dialog: any(hints.dialog) };
}

/**
 * Fingerprint of what the pane shows, without any whitespace: a resized pane re-wraps lines (even inside words), which
 * must not count as activity.
 * @param {string} text
 */
export function paneSignature(text) {
  return createHash("sha1").update(text.replace(/\s+/g, "")).digest("hex").slice(0, 16);
}

/**
 * One line that is safe to type into a TUI: no control characters (a newline would press Enter early), collapsed
 * whitespace, bounded length.
 * @param {string} text
 * @param {number} [max]
 */
export function oneLine(text, max = 1500) {
  const flat = text
    // oxlint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
