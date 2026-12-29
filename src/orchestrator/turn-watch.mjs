/**
 * What became of a message after Enter, once the pane may no longer show it.
 */

import {
  boxText,
  completionFooterAt,
  inputBox,
  matchesAny,
  PROMPT_PREFIX,
  recordedTurns,
  replyEvidence,
  transcriptOf,
  turnEvidence,
  visibleTranscript,
  withoutWhitespace,
} from './composer.mjs';
import { openCodeSubmitted } from './provider-frames.mjs';

/** @import { PaneHints } from '#providers/types.d.ts' */
/** @import { Reader } from './tmux/input.mjs' */
/** @typedef {ReturnType<typeof turnEvidence>} TurnEvidence */

/** Rows that tell the end of one transcript from another. */
const ENDING_ROWS = 3;

/**
 * @param {string[]} lines - Transcript above the composer
 * @returns {string[]} The newest turn, or every row without a prompt
 */
const newestTurn = lines =>
  lines.slice(
    Math.max(
      0,
      lines.findLastIndex(row => PROMPT_PREFIX.test(row))
    )
  );

/**
 * Whether the newest turn is still the one that ended before Enter. A message
 * stands right under that ending, so both scroll out or neither does.
 * @param {string[]} earlier - Transcript before Enter
 * @param {string[]} lines - Later transcript, notices below the turn included
 * @returns {boolean}
 * Whether the transcript still contains the earlier turn's ending.
 */
const sameTurn = (earlier, lines) => {
  const rows = newestTurn(earlier).filter(row => row.trim());
  const ending = withoutWhitespace(rows.slice(-ENDING_ROWS).join(''));
  return (
    ending !== '' &&
    withoutWhitespace(newestTurn(lines).join('')).includes(ending)
  );
};

/**
 * @param {string} pane - Snapshot with a live composer
 * @param {string[]} texts - Ways the message can show
 * @param {PaneHints} hints - Provider markers
 * @returns {boolean}
 * Whether the visible input equals one of the known forms of the text.
 */
const backInBox = (pane, texts, hints) => {
  const lines = pane.split('\n');
  const box = inputBox(lines, hints.composer);
  const input = box ? withoutWhitespace(boxText(lines, box)) : '';
  return texts.some(text => withoutWhitespace(text) === input);
};

/**
 * The CLI puts a message interrupted before any reply back in the box. An
 * equal older message can then be the newest one the transcript shows.
 * @param {string} before - Idle snapshot
 * @param {string} after - Later snapshot with a live composer
 * @param {string[]} texts - Ways the message can show
 * @param {PaneHints} hints - Provider markers
 * @returns {boolean}
 * Whether the same turn has returned its input to the composer.
 */
const takenBack = (before, after, texts, hints) =>
  backInBox(after, texts, hints) &&
  sameTurn(transcriptOf(before, hints).lines, transcriptOf(after, hints).lines);

/**
 * @param {string} before - Idle snapshot
 * @param {string} after - Later snapshot
 * @param {PaneHints} hints - Provider markers
 * @returns {boolean} Whether a turn ended that had not before Enter
 */
const endedSince = (before, after, hints) => {
  const { lines } = transcriptOf(after, hints);
  const done = lines
    .map((line, i) => completionFooterAt(lines, i, hints) || line)
    .findLast(line => matchesAny(hints.done ?? [], line));
  return (
    done !== undefined &&
    !withoutWhitespace(before).includes(withoutWhitespace(done))
  );
};

/**
 * What a ready pane shows of a turn already seen accepted, whose message or
 * an equal older one may have scrolled out of the capture since. A message
 * back in the box, or missing under the turn it followed, was taken back.
 * @param {string} before - Idle snapshot
 * @param {string} after - Later snapshot with a live composer
 * @param {string[]} texts - Ways the message can show
 * @param {PaneHints} hints - Provider markers
 * @returns {'answered'|'history'|'queued'|'failed'|'scrolled'|'displaced'|null} Evidence, if any
 */
export const laterEvidence = (before, after, texts, hints) => {
  const { lines, hasComposer } = transcriptOf(after, hints);
  if (!lines.some(line => line.trim())) {
    return null;
  }
  if (
    backInBox(after, texts, hints) ||
    sameTurn(transcriptOf(before, hints).lines, lines)
  ) {
    return 'displaced';
  }
  const newest = texts.map(
    text => recordedTurns(lines, text, hints, hasComposer).at(-1)?.evidence
  );
  if (newest[0] !== undefined) {
    const evidence = newest.find(Boolean);
    return evidence === 'refused' ? 'failed' : evidence || 'displaced';
  }
  const visible = visibleTranscript(lines, hints, true);
  if (visible.some(line => matchesAny(hints.failed ?? [], line))) {
    return 'failed';
  }
  return visible.some(line => matchesAny(hints.limited, line))
    ? null
    : 'scrolled';
};

/**
 * @param {Reader} pane - Terminal holding the verified submission boundary
 * @param {string} snapshot - Captured transcript
 * @returns {TurnEvidence} Evidence after the retained suffix of the paste
 */
const croppedEvidence = ({ driver, hints }, snapshot) => {
  const response = driver.croppedReply?.(snapshot);
  return response ? replyEvidence(hints, response, true) : null;
};

/**
 * Follow one submission: from being accepted, through a turn long enough to
 * push it out of the capture, to its end.
 * @param {Reader} pane - Terminal
 * @param {{before:string,text:string,chip:string}} input - Expected submission
 * @returns {{ accepted: boolean;
 * refused(snapshot: string): boolean;
 * read(snapshot: string, { busy, ready }: ReturnType<Reader['classify']>):
 * TurnEvidence;
 * }} A stateful reader that records acceptance as later captures arrive.
 */
export const turnWatch = (pane, { before, text, chip }) => {
  const { hints } = pane;
  const texts = chip ? [text, chip] : [text];
  let worked = false;
  let answered = false;
  let displaced = false;
  /**
   * @param {string} snapshot - Display with a live composer
   * @param {boolean} busy - Whether the provider works
   * @returns {TurnEvidence} Evidence once the message itself is not shown
   */
  const readLater = (snapshot, busy) => {
    const later = laterEvidence(before, snapshot, texts, hints);
    displaced ||= later === 'displaced';
    if (displaced || later === 'displaced') {
      return null;
    }
    worked ||= busy && later !== null;
    if (later !== 'scrolled' && later !== 'answered') {
      return later;
    }
    // A message that is gone, or an equal older one, proves nothing alone.
    const replied = answered || endedSince(before, snapshot, hints);
    return worked && replied ? 'answered' : null;
  };
  const watch = {
    accepted: false,
    /**
     * @param {string} snapshot - Display with a usage-limit notice
     * @returns {boolean} Whether this turn was refused before any reply
     */
    refused(snapshot) {
      return (
        !answered &&
        (croppedEvidence(pane, snapshot) === 'refused' ||
          texts.some(
            shape => turnEvidence(before, snapshot, shape, hints) === 'refused'
          ))
      );
    },
    /**
     * @param {string} snapshot - Display after Enter
     * @param {ReturnType<Reader['classify']>} view - Its controls
     * @returns {TurnEvidence} Evidence for the submitted turn
     */
    read(snapshot, { busy, ready }) {
      if (
        !hints.composer &&
        !hints.limited.length &&
        ready &&
        openCodeSubmitted(hints, before, snapshot, text)
      ) {
        return 'history';
      }
      const shown =
        texts
          .map(shape => turnEvidence(before, snapshot, shape, hints))
          .find(Boolean) ?? croppedEvidence(pane, snapshot);
      if (shown === 'refused') {
        return null;
      }
      if (shown && !takenBack(before, snapshot, texts, hints)) {
        displaced = false;
        answered ||= shown === 'answered';
        watch.accepted ||= shown !== 'queued';
        worked ||= watch.accepted && busy;
        return shown;
      }
      // Without a live composer the newest message reads as the input box.
      return watch.accepted && ready ? readLater(snapshot, busy) : null;
    },
  };
  return watch;
};
