import { NO_PANE_HINTS } from './constants.mjs';
import { withoutCode } from './markdown-fences.mjs';
import { matchedRows } from './transcript-match.mjs';

export { withoutCode } from './markdown-fences.mjs';

/** @import { CursorCapture } from './tmux/types.d.ts' */
/** @import { PaneHints } from '#providers/types.d.ts' */
/** @typedef {{start:number,end:number,framed:boolean,bare?:boolean,ambiguous?:boolean}} InputBox */

const BOX_RULE = /^[─━═╌]{3,}$/u;

// tmux renders pasted control characters as terminal actions or printable
// text. This marker belongs only to a boundary verified by the input reader.
export const CODEX_FRAME = '\0';

/**
 * @param {RegExp[]} patterns - Provider markers
 * @param {string} line - Terminal row
 * @returns {boolean}
 * Whether any provider pattern matches, independent of prior matches.
 */
export const matchesAny = (patterns, line) =>
  patterns.some(pattern => {
    pattern.lastIndex = 0;
    return pattern.test(line);
  });

/** Standalone decorations next to the live prompt, never arbitrary output. */
const CODEX_SHORTCUTS = /^\? for shortcuts(?:\s+\d+% context left)?$/iu;
const CODEX_CONTEXT = /^\d+% context left$/iu;
const CODEX_KEYS = /^⏎ send\s+⇧⏎ newline\s+⌃T transcript\s+⌃C quit$/u;
const INPUT_DECORATIONS = [
  /^$/u,
  BOX_RULE,
  CODEX_SHORTCUTS,
  CODEX_CONTEXT,
  CODEX_KEYS,
  /^(?:5h \d+%(?: · week \d+%)?|week \d+%)$/u,
  /^⏵⏵ (?:auto mode on|accept edits on|bypass permissions on)(?: \(shift\+tab to cycle\))?(?: · esc to interrupt)?(?: · ← for agents)?$/iu,
  /^(?:esc to interrupt|paste again to expand)$/iu,
  /^(?:tab agents\s+)?ctrl\+p commands$|^tab agents$/iu,
];

/**
 * @param {string} turn - Between two prompt markers
 * @param {string} text - Expected submission
 * @returns {boolean} Whether only the expected text precedes the input frame
 */
export const matchesTurn = (turn, text) => {
  const body =
    turn.startsWith('\x1b[200~') && turn.endsWith('\x1b[201~')
      ? turn.slice(6, -6)
      : turn;
  const rows = body.trimEnd().split('\n');
  return matchedRows(rows, text) === rows.length;
};

/**
 * Compare captured text across soft wraps, including wraps within a word.
 * @param {string} text - Terminal text
 * @returns {string} Text without spacing and row breaks
 */
export const withoutWhitespace = text => text.replaceAll(/\s+/gu, '');

/**
 * A bounded capture can start partway through an older turn. Check the
 * transcript through the relevant provider output against all retained history.
 * @param {string[]} earlier - Transcript before typing
 * @param {string[]} throughBoundary - Later transcript through a provider boundary
 * @returns {boolean} Whether the boundary could be from older scrollback
 */
export const transcriptContains = (earlier, throughBoundary) =>
  withoutWhitespace(earlier.join('\n')).includes(
    withoutWhitespace(throughBoundary.join('\n'))
  );

/**
 * @param {string[]} lines - Transcript or reply
 * @param {number} start - First row of a usage notice
 * @returns {string[]} The notice including any wrapped continuation rows.
 */
export const usageNoticeRows = (lines, start) => {
  const end = lines.findIndex((line, i) => i > start && !line.trim());
  return lines.slice(start, end === -1 ? undefined : end);
};

// Claude Code draws a no-break space after its marker.
export const PROMPT_PREFIX = /^[>❯›][ \t\u00a0]?/u;

/**
 * @param {string[]} lines - Rows after a possible Codex prompt
 * @returns {boolean}
 * Whether the candidate rows resemble transcript output or a prompt.
 */
const ambiguousCodexRows = lines => lines.some(line => /^[›•■⚠]/u.test(line));

/**
 * Codex uses › for its own prompt. A quoted > and lines that look like
 * a second footer above the actual shortcut row are still input.
 * @param {string[]} lines - Terminal rows
 * @param {number} start - Codex marker
 * @returns {{ start: number;
 * end: number;
 * framed: boolean;
 * bare: boolean;
 * ambiguous: boolean;
 * }} An unframed composer candidate with its bounds and ambiguity markers.
 */
const codexBox = (lines, start) => {
  let end = lines.length;
  while (end > start + 1 && !lines[end - 1].trim()) {
    end--;
  }
  if (
    CODEX_CONTEXT.test(lines[end - 1].trim()) &&
    (CODEX_KEYS.test(lines[end - 2]?.trim()) || !lines[end - 2]?.trim())
  ) {
    end--;
  }
  const footer = matchesAny(
    [CODEX_KEYS, CODEX_SHORTCUTS],
    lines[end - 1].trim()
  );
  if (footer) {
    end--;
  }
  const empty = !boxText(lines, { start, end });
  const bare = footer && empty;
  // Reply-shaped rows can also be pasted text. Neither footer proves where
  // a later marker begins, so only a verified frame can separate those rows.
  const ambiguous =
    (empty && !footer) || ambiguousCodexRows(lines.slice(start + 1, end));
  return { start, end, framed: false, bare, ambiguous };
};

/**
 * @param {string[]} lines - Terminal rows
 * @param {number} bottom - Bottom border
 * @returns {number[]} Candidate upper-border rows in display order.
 */
const frameTops = (lines, bottom) =>
  lines.slice(0, bottom).flatMap((line, i) => {
    if (line.trimEnd() !== lines[bottom].trimEnd()) {
      return [];
    }
    // Keep an enclosing frame when editable rows imitate a second top
    // border. Picking the nearest rule would let the draft hide its start.
    const marker =
      line === CODEX_FRAME
        ? lines[i + 1].startsWith('›')
        : /^[❯>]/u.test(lines[i + 1]);
    return marker ? [i] : [];
  });

/**
 * A framed composer owns every row between its rules. In an unframed
 * composer only markers at the left margin start another turn.
 * @param {string[]} lines - Plain terminal rows
 * @param {PaneHints['composer']} [provider] - Active composer layout
 * @returns {InputBox | null} Bounds and how they were established
 */
export const inputBox = (lines, provider) => {
  const first = lines.findIndex(line => PROMPT_PREFIX.test(line));
  const codex =
    provider === 'codex' ||
    (provider === undefined && lines[first]?.startsWith('›'));
  const marker = codex
    ? lines.findIndex(line => line.startsWith('›'))
    : lines.findLastIndex(line => PROMPT_PREFIX.test(line));
  if (marker < 0) {
    return null;
  }

  const bottom = lines.findLastIndex(
    codex ? line => line === CODEX_FRAME : line => BOX_RULE.test(line.trimEnd())
  );
  if (bottom > marker) {
    const [top, alternate] = frameTops(lines, bottom);
    if (top !== undefined) {
      return {
        start: top + 1,
        end: bottom,
        framed: true,
        ambiguous: alternate !== undefined,
      };
    }
  }

  if (codex) {
    return codexBox(lines, marker);
  }
  let end = lines.length;
  while (
    end > marker + 1 &&
    matchesAny(INPUT_DECORATIONS, lines[end - 1].trim())
  ) {
    end--;
  }
  return { start: marker, end, framed: false };
};

/**
 * A real cursor on the empty prompt distinguishes the bare composer from
 * history that contains a second Codex marker.
 * @param {string[]} lines - Physical terminal rows
 * @param {InputBox} box - Bounds reported by the text parser
 * @param {CursorCapture} [capture] - Cursor from tmux
 * @returns {number | null}
 * The verified composer row index, or null when it cannot be located.
 */
export const bareCodexStart = (lines, box, capture) => {
  if (capture?.cursorColumn !== 2) {
    return box.bare ? box.start : null;
  }
  const { cursorRow } = capture;
  if (
    lines[cursorRow]?.trimEnd() === '›' &&
    matchesAny([CODEX_KEYS, CODEX_SHORTCUTS], lines[box.end]?.trim() ?? '') &&
    lines.slice(cursorRow + 1, box.end).every(line => !line.trim())
  ) {
    return cursorRow;
  }
  return null;
};

/**
 * Match the previously verified composer row even when a paste looks like
 * transcript output. Retain the entire editable region for comparison.
 * @param {string[]} lines - Terminal rows
 * @param {InputBox} box - Bounds reported by the text parser
 * @param {{rows:string[], firstRow?:number}} verified - Transcript above the verified composer
 * @param {CursorCapture} capture - Current pane position
 * @returns {string | null}
 * The captured pane with input framed, or null if the boundary moved.
 */
export const frameCodexInput = (lines, box, verified, capture) => {
  const { rows: transcript, firstRow } = verified;
  // Wrapping can evict rows from the top of a bounded capture. A pasted
  // marker below the cursor or the verified start cannot be the composer.
  const { cursorRow } = capture;
  const limit = Math.min(
    transcript.length,
    cursorRow < 0 ? box.end - 1 : cursorRow,
    box.end - 1
  );
  const candidates = [];
  for (let row = 0; row <= limit; row++) {
    if (!lines[row].startsWith('›')) {
      continue;
    }
    const retained = transcript.slice(transcript.length - row);
    if (retained.every((line, index) => line === lines[index])) {
      candidates.push(row);
    }
  }
  let start = candidates[0] ?? -1;
  if (candidates.length > 1) {
    // A pasted turn can reproduce the transcript, including blank padding.
    // Only the marker at the same physical position can be ours.
    if (firstRow === undefined || capture.firstRow === undefined) {
      return null;
    }
    start = firstRow + transcript.length - capture.firstRow;
    if (!candidates.includes(start)) {
      return null;
    }
  }
  if (start < 0) {
    return null;
  }
  lines.splice(box.end, 0, CODEX_FRAME);
  lines.splice(start, 0, CODEX_FRAME);
  return lines.join('\n');
};

/**
 * Only a verified Codex frame separates history from editable multiline input.
 * @param {string[]} lines - Terminal rows
 * @param {InputBox | null} box - Apparent composer bounds
 * @returns {string[]}
 * Transcript rows with the live input excluded when its boundary is known.
 */
export const paneHistory = (lines, box) => {
  if (box?.framed) {
    return lines.slice(0, box.start - 1);
  }
  if (box?.bare) {
    return lines.slice(0, box.start);
  }
  const end =
    box && lines[box.start].startsWith('›')
      ? lines.findIndex(line => line.startsWith('›'))
      : box?.start;
  return lines.slice(0, end);
};

/**
 * @param {string[]} lines - Rows of a captured pane
 * @param {{start:number,end:number}} box - Bounds of its live composer
 * @returns {string} Editable text with the prompt marker removed.
 */
export const boxText = (lines, box) => {
  const body = lines.slice(box.start, box.end).join('\n').trimEnd();
  return body.replace(PROMPT_PREFIX, '');
};

/**
 * Claude Code hints at its queue inside the empty box. The same words without
 * a queued message above them are someone's draft.
 * @param {string[]} lines - Rows of a captured pane
 * @param {InputBox} box - Live composer
 * @param {PaneHints} [hints] - Provider markers
 * @returns {boolean}
 * Whether the provider's queued status corroborates the placeholder.
 */
export const queuedPlaceholder = (lines, box, hints) =>
  matchesAny(hints?.queuedPrompt ?? [], boxText(lines, box)) &&
  lines.slice(0, box.start).some(line => matchesAny(hints?.queued ?? [], line));

const COMPLETION_CONTINUATION = /^(?:(?:· )?done )?(?:\d{1,2}:\d{2} )?[AP]M$/u;
const COMPLETION_TIMESTAMP = / · done \d{1,2}:\d{2} [AP]M$/u;

/**
 * Read a standalone completion footer ending at this row. Claude's clock
 * can wrap onto the next display row, including its done label.
 * @param {string[]} lines - Transcript or reply
 * @param {number} end - Last candidate display row
 * @param {PaneHints} hints - Provider markers
 * @returns {string} Joined footer or an empty string
 */
export const completionFooterAt = (lines, end, hints) => {
  const row = lines[end] ?? '';
  const previous = lines[end - 1];
  const done = hints.done ?? [];
  if (previous?.trim() === '' && /^\S/u.test(row) && matchesAny(done, row)) {
    return row;
  }
  if (
    hints.composer === 'claude' &&
    lines[end - 2]?.trim() === '' &&
    previous &&
    /^\S/u.test(previous) &&
    COMPLETION_CONTINUATION.test(row.trim())
  ) {
    const footer = `${previous.trimEnd()} ${row.trim()}`;
    if (COMPLETION_TIMESTAMP.test(footer) && matchesAny(done, footer)) {
      return footer;
    }
  }
  return '';
};

/**
 * A spinner marks the end of the user turn but may precede a refusal.
 * @param {PaneHints} hints - Provider markers
 * @param {string[]} response - Provider rows up to the next turn
 * @param {boolean} hasComposer - A live composer immediately follows this reply
 * @returns {"answered" | "failed" | "history" | "queued" | "refused"}
 * The strongest evidence in the reply so far.
 */
export const replyEvidence = (hints, response, hasComposer) => {
  const first = response.find(line => line.trim()) ?? '';
  if (matchesAny(hints.queued ?? [], first)) {
    return 'queued';
  }
  // A reply can start with a fence opener. Keep it when deciding whether
  // the limit notice preceded any reply.
  if (matchesAny(hints.limited, first)) {
    return 'refused';
  }
  const visible = withoutCode(response, { open: true, keepOpener: true });
  if (visible.some(line => matchesAny(hints.failed ?? [], line))) {
    return 'failed';
  }
  const answered = visible.some(
    line =>
      matchesAny(hints.reply, line) &&
      !matchesAny([...hints.busy, ...hints.limited], line)
  );
  // Claude's footer sits at the left margin below a blank row, even when
  // a reply leaves a fence open. The fence may also hide a newer prompt.
  const footer = response.findLastIndex(row => row.trim());
  const done = hints.done ?? [];
  const atComposer =
    hasComposer &&
    completionFooterAt(response, footer, hints) &&
    !response.some(line => PROMPT_PREFIX.test(line));
  const ended =
    (atComposer || visible.some(line => matchesAny(done, line))) &&
    !visible.some(line => matchesAny(hints.limited, line));
  return answered || ended ? 'answered' : 'history';
};

/**
 * A left-margin completion footer followed by a fresh prompt ends the
 * provider turn even if the reply left a Markdown fence open.
 * @param {string[]} lines - Transcript rows
 * @param {PaneHints} hints - Provider markers
 * @param {boolean} [open] - Whether to mask an unfinished fence
 * @returns {string[]} Rows eligible to contain prompt markers
 */
export const visibleTranscript = (lines, hints, open = false) => {
  /**
   * @param {number} i - Candidate footer row
   * @returns {boolean} Whether a new turn follows the footer
   */
  const endTurn = i =>
    lines[i + 1]?.trim() === '' &&
    completionFooterAt(lines, i, hints) !== '' &&
    PROMPT_PREFIX.test(lines.slice(i + 2).find(row => row.trim()) ?? '');
  return withoutCode(lines, { open, endTurn });
};

/**
 * @param {string[]} lines - Rows after a submitted prompt
 * @param {PaneHints} hints - Provider markers
 * @returns {string[]} Reply through the last row before the next prompt
 */
export const responseRows = (lines, hints) => {
  const next = visibleTranscript(lines, hints, true).findIndex(line =>
    PROMPT_PREFIX.test(line)
  );
  return lines.slice(0, next === -1 ? undefined : next);
};

/**
 * @param {PaneHints} hints - Provider markers
 * @returns {RegExp[]} Patterns that indicate activity after a matching prompt.
 */
const activityHints = hints => [
  ...hints.busy,
  ...hints.reply,
  ...(hints.failed ?? []),
  ...(hints.done ?? []),
];

/**
 * A wrapped footer can be the entire response. Use both display rows and
 * the preceding blank, and require it to be the last thing above the composer.
 * @param {string[]} lines - Transcript above the live composer
 * @param {number} start - Candidate first response row
 * @param {PaneHints} hints - Provider markers
 * @param {boolean} hasComposer - A live composer follows the transcript
 * @returns {boolean} Whether a provider response starts at this row
 */
export const responseStartsAt = (lines, start, hints, hasComposer) =>
  matchesAny(activityHints(hints), lines[start] ?? '') ||
  (hasComposer &&
    Boolean(lines[start]?.trim()) &&
    completionFooterAt(lines, start + 1, hints) !== '' &&
    lines.slice(start + 2).every(row => !row.trim()));

/**
 * @param {string[]} response - Reply that begins with a usage refusal
 * @returns {number} Rows through the notice, including wrapped reset text
 */
export const refusalRows = response => {
  const start = response.findIndex(row => row.trim());
  return start + usageNoticeRows(response, start).length;
};

/**
 * Match up to the next prompt or reply. A quoted prompt in a multi-line
 * paste belongs to the message until we have seen the whole paste.
 * @param {string[]} lines - Rows above the live composer
 * @param {string} text - Expected user turn
 * @param {PaneHints} hints - Provider markers
 * @param {boolean} hasComposer - A live composer follows the transcript
 * @returns {{evidence: ReturnType<typeof replyEvidence> | false, end: number}[]}
 * Each turn's evidence and its boundary, including the full notice if refused.
 */
export const recordedTurns = (lines, text, hints, hasComposer) => {
  /** @type {ReturnType<typeof recordedTurns>} */
  const turns = [];
  for (let i = 0; i < lines.length; i++) {
    if (!PROMPT_PREFIX.test(lines[i])) {
      continue;
    }
    const rows = lines.slice(i);
    rows[0] = rows[0].replace(PROMPT_PREFIX, '');
    const consumed = matchedRows(rows, text);
    i += Math.max(0, consumed - 1);
    const promptEnd = i;
    let matches = consumed > 0;
    // Only rows beyond the complete match may be decorations or delimiters.
    while (
      i + 1 < lines.length &&
      !PROMPT_PREFIX.test(lines[i + 1]) &&
      !responseStartsAt(lines, i + 1, hints, hasComposer)
    ) {
      i++;
      matches &&= matchesAny(INPUT_DECORATIONS, lines[i].trim());
    }
    if (hasComposer || responseStartsAt(lines, i + 1, hints, false)) {
      // Keep the blank row that separates a standalone footer from the prompt.
      const start = i > promptEnd && !lines[i].trim() ? i : i + 1;
      const response = responseRows(lines.slice(start), hints);
      const atComposer =
        hasComposer && start + response.length === lines.length;
      const evidence = matches
        ? replyEvidence(hints, response, atComposer)
        : false;
      const end =
        evidence === 'refused' ? start + refusalRows(response) - 1 : i;
      turns.push({ evidence, end });
      i = Math.max(i, start + response.length - 1);
    }
  }
  return turns;
};

/**
 * The rows above the live composer, or all of them without one.
 * @param {string} pane - Captured turns
 * @param {PaneHints} hints - Provider markers
 * @returns {{ lines: string[]; hasComposer: boolean; }}
 * Transcript rows and whether a live composer follows them.
 */
export const transcriptOf = (pane, hints) => {
  const activity = activityHints(hints);
  const lines = pane.split('\n');
  const box = inputBox(lines, hints.composer);
  // A bare prompt followed by a left-margin provider response has
  // become history. Never scan for responses within a live input box.
  const answered =
    box &&
    !box.framed &&
    /^>\s*\S/u.test(lines[box.start]) &&
    lines
      .slice(box.start + 1, box.end)
      .some(line => /^\S/u.test(line) && matchesAny(activity, line));
  if (box && !answered) {
    lines.length = box.framed ? box.start - 1 : box.start;
  }
  return { lines, hasComposer: Boolean(box && !answered) };
};

/**
 * @param {string} before - Idle snapshot
 * @param {string} after - Snapshot following Enter
 * @param {string} text - Submitted message or wake
 * @param {PaneHints} [hints] - Provider activity and reply markers
 * @returns {'answered'|'history'|'queued'|'failed'|'refused'|null} Evidence for this new turn only
 */
export const turnEvidence = (before, after, text, hints = NO_PANE_HINTS) => {
  const { lines, hasComposer } = transcriptOf(after, hints);
  const submitted = recordedTurns(lines, text, hints, hasComposer);
  const newest = submitted.at(-1);
  if (!newest?.evidence) {
    return null;
  }
  const earlier = transcriptOf(before, hints);
  if (newest.evidence === 'refused') {
    // Include the refusal itself. An identical older prompt can scroll out
    // as this refusal appears, leaving the number of matches unchanged.
    return transcriptContains(earlier.lines, lines.slice(0, newest.end + 1))
      ? null
      : 'refused';
  }
  const prior = recordedTurns(earlier.lines, text, hints, earlier.hasComposer);
  return submitted.filter(turn => turn.evidence).length >
    prior.filter(turn => turn.evidence).length
    ? newest.evidence
    : null;
};

/**
 * @param {string} before - Idle snapshot
 * @param {string} after - Snapshot following Enter
 * @param {string} text - Submitted message or wake
 * @param {PaneHints} [hints] - Provider markers
 * @returns {boolean} Whether a new match appeared across the two captures.
 */
export const submittedLine = (before, after, text, hints) =>
  turnEvidence(before, after, text, hints) !== null;
