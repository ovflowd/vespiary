/**
 * Sign-in and first-run screens. A CLI with no usable login, or on a fresh
 * home, sits on a screen (sign-in, theme, security notes, folder trust) that no
 * prompt gets past, and a nudge typed there would answer it. Such a screen is a
 * state of its own (needs_login, needs_setup) with one alert and no wakes; a
 * session that waits to sign in is restarted once a signed-in account can be
 * used (or its own account's login was written since it started), since the
 * CLI reads its login only when it starts. A CLI whose login expired keeps its
 * prompt, so that restart waits for a draft there.
 *
 * A select prompt (one a newer CLI added, or one the seeded config should have
 * kept away) blocks the session the same way. Vespiary never presses a key in
 * one, whatever the pane seems to show: a preview or a question can look like
 * any screen. It gets one alert if it stays, and one when it is gone.
 */

import {
  ALERT_COOLDOWN_MS,
  PROMPT_ALERT_MS,
  SCREEN_RESTART_MIN_MS,
} from './constants.mjs';
import { describePrompt } from './pane-options.mjs';

/**
 * @import {
 *   GuardAction,
 *   GuardResult,
 *   GuardState,
 *   PaneObservation,
 *   PendingWork,
 * } from './types.d.ts'
 */

/** What each screen asks of a human, for its alert. */
const SCREEN_ALERTS = Object.freeze({
  login: {
    kind: 'orchestrator.needs_login',
    text: "The orchestrator is waiting on its CLI's sign-in screen: it has no usable login. It restarts by itself once an account's login file is written (else run vespiary orchestrator restart once signed in).\nTo do: add an account or finish signing one in (vespiary accounts add, then vespiary accounts login for a CLI login), or attach to its session (vespiary orchestrator attach) and sign in there.",
  },
  setup: {
    kind: 'orchestrator.needs_setup',
    text: "The orchestrator is waiting on its CLI's first-run setup (theme, security notes, folder trust or API key confirmation). Vespiary does not answer it.\nTo do: attach to its session (vespiary orchestrator attach) and finish it, or restart it (vespiary orchestrator restart).",
  },
});

/**
 * What the sign-in alert says when the session runs on a known account.
 *
 * @param {NonNullable<PaneObservation['account']>} account - The account
 * @returns {string} Which account, and how to sign it in
 */
const signedOutText = ({ id, cli, label, authKind }) => {
  const how =
    authKind === 'cli_login'
      ? `sign it in (vespiary accounts login ${id})`
      : `replace its credential (vespiary accounts update ${id})`;

  return `The orchestrator's ${cli} account "${label}" is signed out, so it cannot answer. Messages and decided approvals wait until it restarts with the new login by itself, once its prompt holds no unsent text. If the orchestrator may use another account, it moves there.\nTo do: ${how}.`;
};

/**
 * What a select prompt's alerts call it: the CLI and the prompt's title and
 * options.
 *
 * @param {NonNullable<PaneObservation['prompt']>} prompt - The prompt
 * @returns {string} "a Claude Code prompt: "Title" (options: A / B)"
 */
const promptText = prompt =>
  `a ${prompt.cli} prompt: ${describePrompt(prompt)}`;

/**
 * Follows a sign-in or first-run screen: one alert when it appears (at most
 * one an hour per kind, so a session that keeps landing on it does not spam),
 * and fresh activity once it is gone, so the time spent on it does not count
 * as idle.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {PaneObservation} observation - The screen the pane shows and the
 * prompt it is, if any
 * @param {{ now: number, restarts: boolean }} pass - The current time, and
 * whether this pass restarts the session
 * @returns {GuardAction | null} The alert, if one is due
 */
const trackScreen = (
  state,
  { screen = null, prompt = null, account },
  { now, restarts }
) => {
  const current = state.screen;
  if (!screen) {
    if (current) {
      state.screen = null;
      state.lastActivityAt = now;
      state.nudgesInRow = 0;
      state.awaitingSince = null;
    }

    return null;
  }

  if (current?.kind === screen) {
    return null;
  }

  state.screen = { kind: screen, since: now };
  const signedOut = screen === 'login' ? account : undefined;
  if (signedOut && restarts) {
    // Its account has a login the session never read: nobody has to sign in
    // unless the fresh session is refused too.
    return null;
  }

  // Another account signed out after a failover is news of its own.
  const key = signedOut
    ? `screen:${screen}:${signedOut.id}`
    : `screen:${screen}`;
  if (now - (state.alerts[key] ?? 0) < ALERT_COOLDOWN_MS) {
    return null;
  }

  state.alerts[key] = now;

  const alert = SCREEN_ALERTS[screen];
  const text = signedOut ? signedOutText(signedOut) : alert.text;

  return {
    type: 'alert',
    level: 'warn',
    broadcast: true,
    kind: alert.kind,
    text: prompt
      ? `The orchestrator is waiting on ${promptText(prompt)}, part of its first-run setup. Vespiary never answers it.\nTo do: attach to its session (vespiary orchestrator attach) and finish it, or restart it (vespiary orchestrator restart).`
      : text,
  };
};

/**
 * The guard pass while a sign-in or first-run screen shows: its alert, a
 * restart (at most one every few minutes, unless someone just signed in) once
 * a login is ready for a session that waits to sign in, and nothing else.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {PaneObservation} observation - What the session shows
 * @param {{ now: number, pending: PendingWork }} input - The current time and
 * the waiting work
 * @returns {GuardResult | null} The result, or null when no screen shows
 */
export const screenPass = (state, observation, { now, pending }) => {
  const login = observation.screen === 'login';
  const restarts =
    login &&
    observation.accountReady === true &&
    !observation.unconfirmed &&
    !observation.draft &&
    (observation.signedIn ||
      now - state.lastRestartAt >= SCREEN_RESTART_MIN_MS);
  const alert = trackScreen(state, observation, { now, restarts });
  if (!state.screen) {
    return null;
  }

  /** @type {GuardAction[]} */
  const actions = alert ? [alert] : [];
  if (restarts) {
    state.lastRestartAt = now;
    actions.push({ type: 'restart', reason: 'an account became usable' });
  }

  return {
    state,
    status: login ? 'needs_login' : 'needs_setup',
    idleMs: now - state.lastActivityAt,
    pending,
    actions,
  };
};

/**
 * Follows a select prompt the session waits on (a dialog a newer CLI added,
 * or one its config should have kept away). Vespiary never answers it, so
 * one that stays raises one alert with what it asks and how to answer it,
 * and once it is gone, a second one saying so. The same prompt coming back
 * within the cooldown is not raised again.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {PaneObservation} observation - What the pane shows
 * @param {number} now - The current time
 * @returns {GuardAction | null} The alert, if one is due
 */
export const watchPrompt = (state, observation, now) => {
  const prompt = observation.prompt ?? null;
  const current = state.prompt;
  const key = prompt ? promptText(prompt) : null;
  if (current && current.key !== key) {
    state.prompt = null;
    if (current.alerted) {
      return {
        type: 'alert',
        kind: 'orchestrator.prompt_cleared',
        level: 'info',
        broadcast: true,
        text: `The orchestrator is no longer waiting on ${current.key}.`,
      };
    }
  }

  if (!prompt || !key) {
    return null;
  }

  const shown = state.prompt ?? { key, since: now, alerted: false };
  state.prompt = shown;
  const alertKey = `prompt:${key}`;
  if (
    shown.alerted ||
    now - shown.since < PROMPT_ALERT_MS ||
    now - (state.alerts[alertKey] ?? 0) < ALERT_COOLDOWN_MS
  ) {
    return null;
  }

  state.prompt = { ...shown, alerted: true };
  state.alerts[alertKey] = now;

  return {
    type: 'alert',
    kind: 'orchestrator.prompt',
    level: 'warn',
    broadcast: true,
    text: `The orchestrator is waiting on ${key}. Vespiary never answers it, and no message or wake reaches the orchestrator until someone does.\nTo do: attach to its session (vespiary orchestrator attach) and answer it, or restart it (vespiary orchestrator restart).`,
  };
};
