import { hash } from 'node:crypto';

import { maskPane } from '#web/lib/pane-lines.mjs';

import { PANE_LINES } from './constants.mjs';
import { pendingNudge } from './messages.mjs';
import {
  classifyPane,
  decodeInput,
  paneSignature,
  promptInput,
  typeableLine,
} from './pane.mjs';

/** @import { PaneHints } from '#providers/types.d.ts' */
/** @import { TmuxDriver } from './tmux-driver.mjs' */

/** @typedef {'working'|'idle-empty'|'ghost-suggestion'|'own-nudge-unsent'|'human-draft'|'dialog'|'login/setup'|'usage-limit'|'context-full'|'crashed'|'tmux-missing'|'unreadable'} State */

// Only the complete, informational Claude welcome page is safe. A permission
// preview can itself contain a copy of the page or its final line.
const SECURITY_NOTES =
  /^╭─+╮ │ ✻ Welcome to Claude Code │ ╰─+╯ Security notes: 1\. Claude can make mistakes You should always review Claude's responses, especially when running code\. 2\. Due to prompt injection risks, only use it with code you trust For more details see: https:\/\/code\.claude\.com\/docs\/en\/security Press Enter to continue…$/u;
const CONTINUE_PROMPT =
  /(?:^|\n)\s*press enter to (?:continue|confirm)[.…]*$/iu;
const CONTEXT =
  /^\s*(?:[⎿⚠✻•✽■]\s*)?(?:context (?:window )?(?:full|exceeded|limit reached)|(?:auto-)?compacting(?: conversation| context)?|codex ran out of room in the model['’]s context window|conversation too long|prompt is too long|(?:\? for shortcuts\s+)?0% context left)(?:[. …·:(—-].*)?$/iu;

/**
 * @param {string} text - Plain snapshot
 * @param {PaneHints} hints - Provider markers
 */
const contextFull = (text, hints) => {
  for (const line of text.trimEnd().split('\n').slice(-10).toReversed()) {
    if (CONTEXT.test(line)) {
      return true;
    }
    if (hints.reply.some(pattern => pattern.test(line))) {
      return false;
    }
  }
  return false;
};

/**
 * @param {string} capture - Styled snapshot
 * @param {PaneHints} hints - Provider markers
 * @param {number} now - Capture time
 * @param {string} [lastSubmitted] - Last confirmed wake
 */
export const classifyCapture = (capture, hints, now, lastSubmitted) => {
  const { text, ghost } = decodeInput(capture, hints);
  const view = classifyPane(text, hints, now);
  const input = promptInput(text);
  const safe =
    view.screen === 'setup' &&
    !view.dialog &&
    !view.prompt &&
    SECURITY_NOTES.test(text.trim().replaceAll(/\s+/gu, ' '));
  const prompt = !view.ready && CONTINUE_PROMPT.test(text.trimEnd());
  const stuck =
    pendingNudge(input) && input && paneSignature(input) !== lastSubmitted;
  /** @returns {State} One live condition, with user input ahead of recovery. */
  const stateOf = () => {
    if (safe) {
      return 'dialog';
    }
    if (view.screen) {
      return 'login/setup';
    }
    if (view.dialog || view.prompt) {
      return 'dialog';
    }
    if (input) {
      return stuck ? 'own-nudge-unsent' : 'human-draft';
    }
    if (prompt) {
      return 'dialog';
    }
    if (view.limited && !view.busy) {
      return 'usage-limit';
    }
    if (contextFull(text, hints)) {
      return 'context-full';
    }
    if (view.busy) {
      return 'working';
    }
    if (!view.ready || input === null) {
      return 'unreadable';
    }
    return ghost ? 'ghost-suggestion' : 'idle-empty';
  };
  return {
    state: stateOf(),
    text,
    view,
    input,
    safe,
    stuckInput: stuck ? input : undefined,
  };
};

/**
 * @param {TmuxDriver} driver - Session to read
 * @param {string} provider - Active provider
 */
export const readCapture = async ({ tmux, runtime }, provider) => {
  const hints = runtime.getProvider(provider).paneHints;
  const capture = await tmux.capture({ lines: PANE_LINES, ansi: true });
  return {
    capture,
    ...classifyCapture(
      capture,
      hints,
      runtime.clock.now(),
      runtime.guard.lastSubmitted
    ),
  };
};

/** @typedef {{state:State,hash:string,safe:boolean,detail:string,input?:string}} Snapshot */

/**
 * @param {State} state - Terminal condition
 * @param {string} [capture] - Styled text */
const snapshot = (state, capture = state) => ({
  state,
  hash: hash('sha256', capture, 'hex'),
  safe: false,
  detail: '',
});

/** Mask the entire frame before truncating across quoted credentials.
 * @param {string} text - Plain frame
 */
const excerpt = text =>
  typeableLine(
    maskPane(text).trimEnd().split('\n').slice(-8).join('\n').slice(-450),
    450
  );

/**
 * @param {TmuxDriver} driver - Independent access to the terminal
 * @param {string} provider - Active provider
 * @returns {Promise<Snapshot>} A diagnostic with raw input only for our wake
 */
export const diagnose = async (driver, provider) => {
  const probe = await driver.tmux.probe().catch(() => null);
  if (!probe || probe.state === 'unknown') {
    return snapshot('unreadable');
  }
  if (probe.state === 'absent') {
    return snapshot('tmux-missing');
  }
  const read = await readCapture(driver, provider).catch(() => null);
  if (probe.state === 'present' && probe.pane.dead) {
    const detail = read ? excerpt(read.text) : `exit ${probe.pane.exitStatus}`;
    return { ...snapshot('crashed', read?.capture), detail };
  }
  if (!read) {
    return snapshot('unreadable');
  }
  const { state, capture, safe, text, stuckInput } = read;
  const privateInput = [
    'human-draft',
    'own-nudge-unsent',
    'login/setup',
  ].includes(state);
  return {
    ...snapshot(state, capture),
    safe: safe && provider === 'claude',
    input: stuckInput,
    detail: privateInput ? '' : excerpt(text),
  };
};
