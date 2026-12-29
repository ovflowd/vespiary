import { collapseWhitespace, cutText } from '#core/text.mjs';
import { terminalRows } from '#web/lib/terminal.mjs';

import { dialogTail, liveTail, paneBusy } from './activity.mjs';
import {
  boxText,
  CODEX_FRAME,
  bareCodexStart,
  frameCodexInput,
  inputBox,
  paneHistory,
  matchesAny,
  matchesTurn,
  PROMPT_PREFIX,
  queuedPlaceholder,
} from './composer.mjs';
import { MAX_LINE, PANE_LINES } from './constants.mjs';
import { limitNotice } from './pane-capture.mjs';
import { namedPrompt, selectPrompt, setupScreen } from './pane-options.mjs';
import { providerFrame } from './provider-frames.mjs';
import { showsSignedOut } from './signed-out.mjs';

/** @import { CursorCapture } from './tmux/types.d.ts' */
/** @import { PaneHints } from '#providers/types.d.ts' */
/** @import { PaneView, Tmux } from './types.d.ts' */

/**
 * @param {PaneHints} hints - Provider markers
 * @param {string} tail - Visible controls
 * @param {ReturnType<typeof inputBox>} box - Apparent composer bounds
 * @returns {boolean}
 * Whether the provider's ready marker identifies a usable input box.
 */
const readyComposer = (hints, tail, box) =>
  matchesAny(hints.ready, tail) &&
  (hints.composer !== 'codex' || Boolean(box && !box.ambiguous));

/**
 * What the agent's terminal shows: busy (a spinner), ready (its prompt), a
 * dialog waiting for an answer, a sign-in or first-run screen, a select
 * prompt, or a usage-limit notice as its newest reply. A select prompt is
 * never busy, though its "esc to cancel" reads like a spinner's hint.
 *
 * @param {string} text - A `capture-pane` snapshot
 * @param {PaneHints} hints - The provider's patterns
 * @param {number} [now] - The current time, to read the notice's reset
 * @returns {PaneView} What the pane shows
 */
export const classifyPane = (text, hints, now = Date.now()) => {
  const lines = inputPane(text).split('\n');
  const box = inputBox(lines, hints.composer);
  const history = paneHistory(lines, box);
  // A framed prompt separates the transcript from editable content.
  // Keep the marker and status rows so live controls still block typing.
  if (box?.framed) {
    lines.splice(box.start, box.end - box.start, lines[box.start][0]);
    box.end = box.start + 1;
  }
  const tail = liveTail(lines.join('\n'));
  const ready = readyComposer(hints, tail, box);
  const transcript = Boolean(
    box && (box.framed || (ready && lines[box.start].startsWith('›')))
  );
  const dialog = matchesAny(
    hints.dialog,
    box && transcript ? dialogTail([...lines], box.start, hints) : tail
  );
  const known = namedPrompt(hints, tail, ready);
  const busy = paneBusy(lines, box, hints, { ready, transcript });
  const signedOut =
    !busy && !dialog && showsSignedOut(lines, box, history, hints);
  const screen = setupScreen(hints, tail, { ready, dialog, signedOut, known });
  const prompt = ready
    ? null
    : selectPrompt(hints, tail, { dialog, screen, known });
  // A named offer's own options can read as a dialog (the renderer offer's
  // "❯ 1. Yes, try it"); it is the prompt, not a confirmation dialog.
  const offer = known !== null && known.screen === undefined;

  return {
    busy: prompt === null && busy,
    ready,
    dialog: dialog && !offer,
    screen,
    limited: limitNotice(history, hints, now),
    prompt,
  };
};

/**
 * Whether typing must wait: a keypress would answer a dialog, a sign-in or
 * first-run screen, or a select prompt.
 *
 * @param {PaneView} view - What the pane shows
 * @returns {boolean} True when nothing may be typed
 */
export const blocksTyping = view =>
  view.busy || view.dialog || view.screen !== null || view.prompt !== null;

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
 * @returns {string} The line, marked as cut when longer
 */
export const typeableLine = (text, max = MAX_LINE) =>
  cutText(
    collapseWhitespace(text.replaceAll(/[\p{Cc}\u2028\u2029]+/gu, ' ')),
    max
  );

/**
 * The terminal decoder maps bright black to #999999 and indexed and true
 * colour greys to RGB. Keep light foregrounds used for ordinary text.
 * @param {string | undefined} fg - Decoded foreground
 * @returns {boolean} Whether the foreground color can mark placeholder text.
 */
const mutedGrey = fg => {
  if (fg === '#999999') {
    return true;
  }
  const grey = /^rgb\((\d+) \1 \1\)$/u.exec(fg ?? '');
  return grey !== null && Number(grey[1]) > 0 && Number(grey[1]) <= 188;
};

/**
 * @param {ReturnType<typeof terminalRows>} rows - Candidate prompt rows
 * @param {number} width - Width of the prompt marker
 * @returns {boolean} Whether the rows show a visible inline suggestion.
 */
const suggestion = (rows, width) => {
  let skip = width;
  let visible = false;
  for (const { runs } of rows) {
    for (const { text, ink } of runs) {
      const content = text.slice(skip);
      skip = Math.max(0, skip - text.length);
      if (content.trim()) {
        if (!ink.dim && !mutedGrey(ink.fg)) {
          return false;
        }
        visible = true;
      }
    }
  }
  return visible;
};

/**
 * Claude renders a suggestion inside an empty prompt. Ignore it only if
 * every visible character after the marker is dim, keeping mixed drafts
 * intact for exact comparison before Enter or Ctrl-U.
 * @param {string} capture - Styled tmux snapshot
 * @param {PaneHints} [hints] - Provider patterns for screens that block typing
 * @returns {string} Plain pane for the guard and input checks
 */
export const inputPane = (capture, hints) => {
  if (!capture.includes('\x1b')) {
    return capture;
  }
  const rows = terminalRows(capture.split('\n'));
  const lines = rows.map(row => row.runs.map(run => run.text).join(''));
  return (
    providerFrame(lines, rows, hints) ?? withoutSuggestion(lines, rows, hints)
  );
};

/**
 * @param {string[]} lines - Decoded pane
 * @param {ReturnType<typeof terminalRows>} rows - Styled pane
 * @param {PaneHints} [hints] - Provider layout
 * @returns {string} Plain text without a verified suggestion
 */
const withoutSuggestion = (lines, rows, hints) => {
  const box = inputBox(lines, hints?.composer);
  const plain = lines.join('\n');
  if (!box || (box.framed && box.ambiguous)) {
    return plain;
  }
  const { end } = box;
  const codex = !box.framed && lines[box.start].startsWith('›');
  const start = codex
    ? lines.findLastIndex(line => line.startsWith('›'))
    : box.start;
  const prefix = lines[start].match(PROMPT_PREFIX)?.[0] ?? '';
  if (!suggestion(rows.slice(start, end), prefix.length)) {
    return plain;
  }
  // The placeholder's styling identifies this row even when a draft
  // could contain the same prompt and reply characters.
  if (codex) {
    lines.splice(start, end - start, CODEX_FRAME, prefix, CODEX_FRAME);
  } else {
    // A dim Claude menu selection can use the same marker as the input box.
    if (!box.framed && hints && blocksTyping(classifyPane(plain, hints))) {
      return plain;
    }
    lines.splice(start, end - start, prefix);
  }
  return lines.join('\n');
};

/**
 * @param {Tmux} tmux - Live terminal
 * @param {PaneHints} hints - Provider patterns
 * @returns {Promise<CursorCapture>}
 * Styled text with cursor coordinates, or -1 coordinates if unavailable.
 */
const captureForInput = async (tmux, hints) => {
  if (hints.composer === 'codex' && tmux.captureWithCursor) {
    return tmux.captureWithCursor();
  }
  const text = await tmux.capture({ lines: PANE_LINES, ansi: true });
  return { text, cursorRow: -1, cursorColumn: -1 };
};

/**
 * When typing replaces a verified blank Codex prompt, its row stays the
 * composer while the retained transcript uniquely identifies its boundary.
 * A pasted second marker must never move this boundary.
 * @param {Tmux} tmux - Live terminal
 * @returns {(hints: PaneHints) => Promise<string>}
 * A reader that retains the last verified boundary between captures.
 */
export const inputReader = tmux => {
  /** @type {{rows:string[], firstRow?:number} | null} */
  let transcript = null;
  /**
   * @param {PaneHints} hints - Provider patterns
   * @returns {Promise<string>}
   * A styled capture with any retained composer boundary restored.
   */
  return async hints => {
    const positioned = await captureForInput(tmux, hints);
    const pane = inputPane(positioned.text, hints);
    const lines = pane.split('\n');
    const box = inputBox(lines, hints.composer);
    if (!box || !lines[box.start].startsWith('›')) {
      return pane;
    }
    const start = box.framed
      ? box.start - 1
      : bareCodexStart(lines, box, positioned);
    if (start !== null) {
      const { firstRow } = positioned;
      transcript = { rows: lines.slice(0, start), firstRow };
    }
    if (box.framed || !transcript) {
      return pane;
    }
    const framed = frameCodexInput(lines, box, transcript, positioned);
    if (!framed) {
      transcript = null;
    }
    return framed ?? pane;
  };
};

/**
 * @param {string} pane - Captured terminal
 * @param {PaneHints} [hints] - Active provider
 * @returns {string | null} Live input, or null during a redraw
 */
export const promptInput = (pane, hints) => {
  const lines = inputPane(pane, hints).split('\n');
  const box = inputBox(lines, hints?.composer);
  if (!box || box.ambiguous) {
    return null;
  }
  return queuedPlaceholder(lines, box, hints) ? '' : boxText(lines, box);
};

/**
 * @param {string} pane - Snapshot including the input box
 * @param {PaneHints} [hints] - Active provider
 * @returns {boolean} Whether the input is visible and blank.
 */
export const emptyPrompt = (pane, hints) => promptInput(pane, hints) === '';

/**
 * @param {string} pane - Captured terminal
 * @param {string} text - Literal line just typed
 * @param {PaneHints} [hints] - Active provider
 * @returns {boolean} Whether the prompt still contains the expected text.
 */
export const typedLine = (pane, text, hints) =>
  matchesTurn(promptInput(pane, hints) ?? '', text);

/**
 * A bracketed paste may be collapsed to a single provider chip.
 * @param {string} input - Complete composer contents
 * @param {string} text - Payload sent through the paste buffer
 * @param {PaneHints} [hints] - Provider that received the paste
 * @returns {boolean}
 * Whether the compact indicator could represent the expected paste.
 */
export const pasteChip = (input, text, hints) => {
  const openCode = /^\[Pasted ~(\d+) lines\]$/u.exec(input);
  if (openCode && !hints?.composer) {
    return Number(openCode[1]) === text.split('\n').length;
  }
  const chars = /^\[Pasted Content (\d+) chars\]$/u.exec(input);
  if (chars) {
    return Number(chars[1]) === Array.from(text).length;
  }
  const lines = /^\[Pasted text(?: #\d+)? \+?(\d+) lines?\]$/u.exec(input);
  // Claude Code counts line breaks, one fewer than the lines of the payload.
  const count = text.split('\n').length;
  return Boolean(lines && [count, count - 1].includes(Number(lines[1])));
};

/**
 * @param {string} text - Complete payload
 * @returns {boolean} Whether to send a bracketed paste
 */
export const needsPaste = text => text.includes('\n') || text.length > 1024;

/**
 * @param {PaneHints} hints - Provider markers
 * @param {string} before - Verified empty composer
 * @param {string} pasted - First capture of the paste
 * @param {string} text - Pasted payload
 * @returns {string} The exact chip, or an empty string
 */
export const renderedChip = (hints, before, pasted, text) => {
  const input = promptInput(pasted, hints) ?? '';
  // Claude can omit the line count. Bind that form only to a fresh,
  // bracketed paste in its framed composer, never to a later guard read.
  const numbered =
    hints.composer === 'claude' &&
    /^\[Pasted text #[1-9]\d*\]$/u.test(input) &&
    !before.includes(input) &&
    inputBox(pasted.split('\n'), hints.composer)?.framed &&
    inputBox(before.split('\n'), hints.composer)?.framed;
  return pasteChip(input, text, hints) || numbered ? input : '';
};
