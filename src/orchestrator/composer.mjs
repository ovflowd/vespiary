import { NO_PANE_HINTS } from './constants.mjs';

/** @import { PaneHints } from '#providers/types.d.ts' */

const BOX_RULE = /^[─━═╌]{3,}$/u;

/**
 * @param {RegExp[]} patterns - Provider markers
 * @param {string} line - Terminal row
 */
const matchesAny = (patterns, line) =>
  patterns.some(pattern => {
    pattern.lastIndex = 0;
    return pattern.test(line);
  });

/** Standalone decorations next to the live prompt, never arbitrary output. */
const INPUT_DECORATIONS = [
  /^$/u,
  BOX_RULE,
  /^\? for shortcuts(?:\s+\d+% context left)?$/iu,
  /^\d+% context left$/iu,
  /^⏎ send\s+⇧⏎ newline\s+⌃T transcript\s+⌃C quit$/u,
  /^(?:5h \d+%(?: · week \d+%)?|week \d+%)$/u,
  /^⏵⏵ (?:auto mode on|accept edits on|bypass permissions on)(?: \(shift\+tab to cycle\))?$/iu,
  /^(?:tab agents\s+)?ctrl\+p commands$|^tab agents$/iu,
];

/**
 * @param {string} turn - Between two prompt markers
 * @param {string} text - Expected submission
 * @returns {boolean} Whether only the expected text precedes the input frame
 */
export const matchesTurn = (turn, text) => {
  // A soft wrap can split a word. A hard break belongs to the message,
  // including when the next row starts with a quoted prompt marker.
  const body =
    turn.startsWith('\x1b[200~') && turn.endsWith('\x1b[201~')
      ? turn.slice(6, -6)
      : turn;
  let offset = 0;
  for (const [i, row] of body.split('\n').entries()) {
    let part = row.trimEnd();
    if (i) {
      if (text[offset] === '\n') {
        offset++;
        if (!text.startsWith(part, offset)) {
          part = part.replace(/^ {2}/u, '');
        }
      } else {
        if (text[offset] === ' ') {
          offset++;
        }
        part = part.trimStart();
      }
    }
    if (!text.startsWith(part, offset)) {
      return false;
    }
    offset += part.length;
  }
  return offset === text.length;
};

export const PROMPT_PREFIX = /^[>❯›][ \t]?/u;

/**
 * A framed composer owns every row between its rules. In an unframed
 * composer only markers at the left margin start another turn.
 * @param {string[]} lines - Plain terminal rows
 */
export const inputBox = lines => {
  const marker = lines.findLastIndex(line => PROMPT_PREFIX.test(line));
  if (marker < 0) {
    return null;
  }

  const bottom = lines.findLastIndex(line => BOX_RULE.test(line.trimEnd()));
  if (bottom > marker) {
    const top = lines.findLastIndex(
      (line, i) => i < bottom && BOX_RULE.test(line.trimEnd())
    );
    if (top >= 0 && PROMPT_PREFIX.test(lines[top + 1])) {
      return { start: top + 1, end: bottom };
    }
  }

  let end = lines.length;
  while (
    end > marker + 1 &&
    matchesAny(INPUT_DECORATIONS, lines[end - 1].trim())
  ) {
    end--;
  }
  return { start: marker, end };
};

/**
 * @param {string[]} lines - Rows of a captured pane
 * @param {{start:number,end:number}} box - Bounds of its live composer
 */
export const boxText = (lines, box) => {
  const body = lines.slice(box.start, box.end).join('\n').trimEnd();
  return body === '› Ask Codex to do anything'
    ? ''
    : body.replace(PROMPT_PREFIX, '');
};

/**
 * Match up to the next prompt or reply. A quoted prompt in a multi-line
 * paste belongs to the message until we have seen the whole paste.
 * @param {string[]} lines - Rows above the empty composer
 * @param {string} text - Expected user turn
 * @param {RegExp[]} activity - Provider reply or working markers
 * @param {boolean} empty - A new composer follows the transcript
 */
const recordedTurns = (lines, text, activity, empty) => {
  const turns = [];
  for (let i = 0; i < lines.length; i++) {
    if (!PROMPT_PREFIX.test(lines[i])) {
      continue;
    }
    const body = [lines[i].replace(PROMPT_PREFIX, '')];
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      if (matchesAny(activity, next) || PROMPT_PREFIX.test(next)) {
        if (!text.includes('\n') || !text.startsWith(`${body.join('\n')}\n`)) {
          break;
        }
      }
      body.push(next);
      i++;
    }
    while (
      body.length > 1 &&
      matchesAny(INPUT_DECORATIONS, body.at(-1)?.trim() ?? '')
    ) {
      body.pop();
    }
    if (empty || matchesAny(activity, lines[i + 1] ?? '')) {
      turns.push(matchesTurn(body.join('\n'), text));
    }
  }
  return turns;
};

/**
 * @param {string} before - Idle snapshot
 * @param {string} after - Snapshot following Enter
 * @param {string} text - Submitted message or wake
 * @param {PaneHints} [hints] - Provider activity and reply markers
 * @returns {boolean} Whether a new copy was recorded outside the composer
 */
export const submittedLine = (before, after, text, hints = NO_PANE_HINTS) => {
  const activity = [...hints.busy, ...hints.reply];
  /** @param {string} pane - Captured turns */
  const turns = pane => {
    const lines = pane.split('\n');
    const box = inputBox(lines);
    const empty = box !== null && boxText(lines, box) === '';
    if (empty) {
      lines.length = box.start;
    }
    return recordedTurns(lines, text, activity, empty);
  };
  const submitted = turns(after);
  return (
    submitted.at(-1) === true &&
    submitted.filter(Boolean).length > turns(before).filter(Boolean).length
  );
};
