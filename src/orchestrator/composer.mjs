import { SGR } from '#web/lib/pane-lines.mjs';

import { LIVE_LINES, PANE_LINES } from './constants.mjs';
import {
  classifyPane,
  emptyPrompt,
  inputDecoration,
  paneSignature,
  submittedLine,
} from './pane.mjs';

/** @import { TmuxDriver } from './tmux-driver.mjs' */

const MARKER = /^([ \t]*[>❯›])[ \t]*/u;
const SUGGESTION =
  /^(?:2|90|38;5;(?:8|23[2-9]|24\d|25[0-5])|38;2;(\d+);\1;\1)$/u;

/**
 * Only a fully styled suggestion can stand in for an empty composer. An
 * unstyled prefix before a dim completion belongs to the person typing.
 * @param {string} row - Prompt with tmux SGR
 */
const composerRow = row => {
  const plain = row.replaceAll(SGR, '');
  const marker = MARKER.exec(plain)?.[1];
  if (!marker) {
    return plain;
  }
  if (emptyPrompt(plain)) {
    return marker;
  }
  for (const match of row.matchAll(SGR)) {
    const prefix = row.slice(0, match.index).replaceAll(SGR, '').trimEnd();
    const rest = row.slice(match.index + match[0].length).trimEnd();
    if (
      prefix === marker &&
      SUGGESTION.test(match[1]) &&
      rest.startsWith(rest.replaceAll(SGR, ''))
    ) {
      return marker;
    }
  }
  return plain;
};

/**
 * Keep the style of the last prompt until suggestions have been identified.
 * @param {TmuxDriver} driver - Active session
 */
export async function captureInput(driver) {
  const raw = await driver.tmux.capture({ lines: PANE_LINES, ansi: true });
  const rows = raw.split('\n');
  const at = rows.findLastIndex(row => MARKER.test(row.replaceAll(SGR, '')));
  if (at >= 0 && rows.slice(at + 1).every(inputDecoration)) {
    rows[at] = composerRow(rows[at]);
  }
  return rows.join('\n').replaceAll(SGR, '');
}

/**
 * A TUI can indent continuations or wrap the text itself even with tmux -J.
 * Restore a space at a wrap only where the original input has one.
 * @param {string[]} lines - Terminal rows
 * @param {number} start - Prompt row
 * @param {string} text - Input the daemon sent
 * @returns {number} Length of a complete echo, or zero
 */
function echoLength(lines, start, text) {
  let offset = 0;
  for (let i = start; i < lines.length; i++) {
    const row =
      i === start ? lines[i].replace(MARKER, '') : lines[i].trimStart();
    const part = row.trimEnd();
    if (!text.startsWith(part, offset)) {
      return 0;
    }
    offset += part.length;
    if (offset === text.length) {
      return i - start + 1;
    }
    if (!part && text[offset] !== '\n') {
      return 0;
    }
    if (text[offset] === '\n') {
      offset++;
      while (text[offset] === ' ' || text[offset] === '\t') {
        offset++;
      }
    } else if (text[offset] === ' ') {
      offset++;
    }
  }
  return 0;
}

/**
 * @param {string} pane - Current display
 * @param {string} text - The pending paste
 */
export function ownDraft(pane, text) {
  const lines = pane.split('\n');
  return lines.some((line, i) => {
    if (!MARKER.test(line)) {
      return false;
    }
    const length = echoLength(lines, i, text);
    return length > 0 && lines.slice(i + length).every(inputDecoration);
  });
}

/**
 * Collapse only the exact prompt-prefixed echo. A real dialog above or
 * below it stays visible, even when it asks the same question.
 * @param {string} pane - Captured terminal
 * @param {string} text - Known daemon input
 */
function foldInput(pane, text) {
  const lines = pane.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const match = MARKER.exec(lines[i]);
    if (match) {
      const length = echoLength(lines, i, text);
      if (length) {
        lines.splice(i, length, `${match[1]} ${paneSignature(text)}`);
      }
    }
  }
  return lines.join('\n');
}

/**
 * @param {TmuxDriver} driver - Active session
 * @param {string} pane - Captured terminal
 * @param {import('#providers/types.d.ts').PaneHints} hints - Provider patterns
 */
export function classifyInput(driver, pane, hints) {
  const now = driver.runtime.clock.now();
  const view = classifyPane(pane, hints, now);
  if (view.screen || view.prompt || !(view.busy || view.dialog)) {
    return view;
  }
  const visible = driver.echoes.reduce(foldInput, pane);
  return visible === pane ? view : classifyPane(visible, hints, now);
}

/**
 * @param {TmuxDriver} driver - Active session
 * @param {string} text - Input just sent to this pane
 */
export function rememberInput(driver, text) {
  driver.echoes = [text, ...driver.echoes.slice(0, LIVE_LINES - 1)];
}

/**
 * A pasted message can itself contain prompt and reply markers.
 * @param {string} before - Last snapshot before Enter
 * @param {string} after - Snapshot following Enter
 * @param {string} text - Input to verify
 * @param {import('#providers/types.d.ts').PaneHints} hints - Provider patterns
 */
export const confirmedInput = (before, after, text, hints) =>
  !text.includes('\n')
    ? submittedLine(before, after, text, hints)
    : submittedLine(
        foldInput(before, text),
        foldInput(after, text),
        paneSignature(text),
        hints
      );
