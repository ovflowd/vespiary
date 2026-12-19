import { hash } from 'node:crypto';

import { maskPane } from '#web/lib/pane-lines.mjs';

import { claudeBox } from './chat-view.mjs';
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
 * Menu selections also use prompt markers, but never inside a composer.
 * @param {string} text - Plain frame
 * @param {PaneHints} hints - Provider markers
 * @param {import('./types.d.ts').PaneView} view - Screen markers to reconcile with live input
 */
const composer = (text, hints, view) => {
  const lines = text.trimEnd().split('\n');
  const box = claudeBox(lines, hints);
  // Older Claude frames have side borders. We cannot safely compare their
  // contents with an automatic wake, even when the box looks empty.
  const framed = box >= 0;
  const rounded = framed && lines[box].startsWith('╭');
  const input = rounded ? null : promptInput(text);
  // An unframed marker can belong to a numbered menu or an earlier turn
  // above a live dialog.
  const draft = input && (framed || !/^\d+\.\s|\n/u.test(input));
  // The controller also acts on screen and prompt markers in this view.
  if (draft || rounded) {
    view.screen = null;
    view.prompt = null;
    view.dialog = false;
  }
  return { rounded, input };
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
  const { rounded, input } = composer(text, hints, view);
  const safe =
    view.screen === 'setup' &&
    !view.dialog &&
    !view.prompt &&
    SECURITY_NOTES.test(text.trim().replaceAll(/\s+/gu, ' '));
  const dialog = view.dialog || view.prompt || safe;
  const prompt = !view.ready && CONTINUE_PROMPT.test(text.trimEnd());
  const limited = view.limited && !view.busy;
  const stuck =
    pendingNudge(input) && input && paneSignature(input) !== lastSubmitted;
  /** @returns {State} One live condition, with user input ahead of recovery. */
  const stateOf = () => {
    if (rounded) {
      return 'unreadable';
    }
    if (view.screen && !safe) {
      return 'login/setup';
    }
    if (dialog) {
      return 'dialog';
    }
    if (input) {
      return stuck ? 'own-nudge-unsent' : 'human-draft';
    }
    if (prompt) {
      return 'dialog';
    }
    if (limited) {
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

/** @typedef {{state:State,hash:string,safe:boolean,restartable:boolean,detail:string,input?:string}} Snapshot */

/**
 * @param {State} state - Terminal condition
 * @param {string} [capture] - Styled text */
const snapshot = (state, capture = state) => ({
  state,
  hash: hash('sha256', capture, 'hex'),
  safe: false,
  restartable: state === 'crashed' || state === 'tmux-missing',
  detail: '',
});

/**
 * A live pane needs a confirmed empty composer, a blank capture or a
 * recognizable sign-in screen. Replies can quote individual login steps.
 * @param {ReturnType<typeof classifyCapture>} read - Live pane
 */
const canRestart = ({ text, view, input, state }) => {
  if (state === 'unreadable') {
    return text.trim() === '';
  }
  if (state !== 'login/setup') {
    return input === '';
  }
  if (view.screen !== 'login') {
    return false;
  }
  if (/^\s*>_ Welcome to Codex,/u.test(text)) {
    return (
      /^\d+\. (?:Sign in with ChatGPT|Provide your own API key)/u.test(
        input ?? ''
      ) && /Press Enter to continue\s*$/iu.test(text)
    );
  }
  return (
    input === null &&
    /^\s*╭─+╮\s*│ ✻ Welcome to Claude Code\s*│/u.test(text) &&
    ((/^ +❯ \d+\. /mu.test(text) &&
      / 3\. 3rd-party platform[^\n]*\s*$/u.test(text)) ||
      /Paste code here if prompted >\s*$/u.test(text))
  );
};

/**
 * Only dialogs need an excerpt. Cut off possible input even when a menu
 * marker and a composer look alike, and mask before truncating.
 * @param {string} text - Plain frame
 */
const excerpt = text => {
  const output = maskPane(text).split(/^[ \t]*(?:│[ \t]*)?[>❯›]/mu, 1)[0];
  return typeableLine(
    output.trimEnd().split('\n').slice(-8).join('\n').slice(-450),
    450
  );
};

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
    const detail = `exit ${probe.pane.exitStatus}`;
    return { ...snapshot('crashed', read?.capture), detail };
  }
  if (!read) {
    return snapshot('unreadable');
  }
  const { state, capture, safe, text, stuckInput } = read;
  return {
    ...snapshot(state, capture),
    safe: safe && provider === 'claude',
    input: stuckInput,
    restartable: canRestart(read),
    detail: state === 'dialog' ? excerpt(text) : '',
  };
};
