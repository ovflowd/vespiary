import { awaitsCredential, redactText } from './redact.mjs';

// Only numeric SGR is meaningful in a snapshot. OSC links and cursor controls
// must never be replayed, even when the printable text is unchanged.
// oxlint-disable-next-line no-control-regex
export const SGR = /\u001b\[([\d;]*)m/gu;

/**
 * Keep SGR only where removing it produces exactly the transcript text.
 * @param {string} line - One logical line, before wrapping
 * @returns {{safe:string, reset:string, pending:boolean|null}} Text and header state
 */
const inspectLine = line => {
  const clean = redactText(line);
  const plain = line.replaceAll(SGR, '');
  // Discarding a styled line can also discard a reset from tmux.
  const reset = plain === line ? '' : '\x1b[m';
  return {
    safe: clean === plain ? line : `${reset}${clean}`,
    reset,
    pending: clean.trim() ? awaitsCredential(line) : null,
  };
};

/**
 * Reuse scans of unchanged history in this stream only. Whether a line
 * continues a header depends on its new neighbours, even for cached lines.
 * @returns {(text:string)=>string[]} Masked lines for each capture
 */
export const createPaneReader = () => {
  /** @type {Map<string, ReturnType<typeof inspectLine>>} */
  let previous = new Map();
  return text => {
    let pending = false;
    const current = new Map();
    const lines = text
      .trimEnd()
      .split('\n')
      .map(line => {
        const result =
          previous.get(line) ?? current.get(line) ?? inspectLine(line);
        current.set(line, result);
        const safe = pending
          ? `${result.reset}${redactText(line).replace(/^(\s*)\S.*/u, '$1[redacted]')}`
          : result.safe;
        pending = result.pending ?? pending;
        return safe;
      });
    previous = current;
    return lines.slice(-2000);
  };
};

/**
 * Mask a one-off snapshot without sharing its history.
 * @param {string} text - Snapshot text
 * @returns {string[]} Safe rows
 */
export const paneLines = text => createPaneReader()(text);
