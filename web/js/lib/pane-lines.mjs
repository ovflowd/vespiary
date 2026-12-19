import { awaitsCredential, redactText } from './redact.mjs';

// Only numeric SGR is meaningful in a snapshot. OSC links and cursor controls
// must never be replayed, even when the printable text is unchanged.
// oxlint-disable-next-line no-control-regex
export const SGR = /\u001b\[([\d;]*)m/gu;

/**
 * Scan the whole frame before splitting so shell quotes can span lines.
 * Preserve numeric SGR only on unchanged lines, including any tmux reset.
 * @param {string} text - Raw snapshot
 * @returns {string} Safe snapshot
 */
export const maskPane = text => {
  const clean = redactText(text, { pane: true }).split('\n');
  let pending = false;
  return text
    .split('\n')
    .map((line, index) => {
      const plain = line.replaceAll(SGR, '');
      const safe = pending
        ? clean[index].replace(/^(\s*)\S.*/u, '$1[redacted]')
        : clean[index];
      if (clean[index].trim()) {
        pending = awaitsCredential(line);
      }
      return safe === plain ? line : (plain === line ? '' : '\x1b[m') + safe;
    })
    .join('\n');
};

/**
 * @param {string} text - Snapshot text
 * @returns {string[]} Safe rows
 */
export const paneLines = text =>
  maskPane(text).trimEnd().split('\n').slice(-2000);
