/**
 * Sign-in and first-run screens. A CLI with no usable login, or on a fresh
 * home, sits on a screen (sign-in, theme, security notes, folder trust) that no
 * prompt gets past, and a nudge typed there would answer it. Such a screen is a
 * state of its own (needs_login, needs_setup) with one alert and no wakes; a
 * session that waits to sign in is restarted once a signed-in account can be
 * used (or its own account's login was written since it started), since the
 * CLI reads its login only when it starts.
 */

import { ALERT_COOLDOWN_MS, SCREEN_RESTART_MIN_MS } from './constants.mjs';

/** @import { SetupScreen } from '#providers/types.d.ts' */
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
    text: "The orchestrator is waiting on its CLI's sign-in screen: it has no usable login. Add an account or finish signing one in (vespiary accounts add, then vespiary accounts login for a CLI login) and it restarts with it once the login file is written (else run vespiary orchestrator restart once signed in); or attach to its session (vespiary orchestrator attach) and sign in there.",
  },
  setup: {
    kind: 'orchestrator.needs_setup',
    text: "The orchestrator is waiting on its CLI's first-run setup (theme, security notes, folder trust or API key confirmation). Vespiary does not answer it: attach to its session (vespiary orchestrator attach) and finish it, or restart it (vespiary orchestrator restart).",
  },
});

/**
 * Follows a sign-in or first-run screen: one alert when it appears (at most
 * one an hour per kind, so a session that keeps landing on it does not spam),
 * and fresh activity once it is gone, so the time spent on it does not count
 * as idle.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {SetupScreen | null} screen - The screen the pane shows, if any
 * @param {number} now - The current time
 * @returns {GuardAction | null} The alert, if one is due
 */
const trackScreen = (state, screen, now) => {
  const current = state.screen;
  if (!screen) {
    if (current) {
      state.screen = null;
      state.lastActivityAt = now;
      state.nudgesInRow = 0;
    }

    return null;
  }

  if (current?.kind === screen) {
    return null;
  }

  state.screen = { kind: screen, since: now };
  const key = `screen:${screen}`;
  if (now - (state.alerts[key] ?? 0) < ALERT_COOLDOWN_MS) {
    return null;
  }

  state.alerts[key] = now;

  return {
    type: 'alert',
    level: 'warn',
    broadcast: true,
    ...SCREEN_ALERTS[screen],
  };
};

/**
 * The guard pass while a sign-in or first-run screen shows: its alert, a
 * restart (at most one every few minutes) once a login is ready for a session
 * that waits to sign in, and nothing else.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {PaneObservation} observation - What the session shows
 * @param {{ now: number, pending: PendingWork }} input - The current time and
 * the waiting work
 * @returns {GuardResult | null} The result, or null when no screen shows
 */
export const screenPass = (state, observation, { now, pending }) => {
  const alert = trackScreen(state, observation.screen ?? null, now);
  if (!state.screen) {
    return null;
  }

  const login = state.screen.kind === 'login';
  /** @type {GuardAction[]} */
  const actions = alert ? [alert] : [];
  if (
    login &&
    observation.accountReady &&
    now - state.lastRestartAt >= SCREEN_RESTART_MIN_MS
  ) {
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
