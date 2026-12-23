import { CLAUDE_LIMIT_MENU } from '#providers/claude/constants.mjs';
import {
  cooldownUntil,
  describeReset,
  USAGE_LIMIT_FALLBACK_MS,
} from '#providers/limits.mjs';

import { STARTING_GRACE_MS, USAGE_RESTORED_BUSY_TICKS } from './constants.mjs';
import { endAlerts } from './start-backoff.mjs';

/**
 * @import {
 *   GuardAction,
 *   GuardSettings,
 *   GuardState,
 *   PaneObservation,
 *   PanePrompt,
 *   UsageLimited,
 *   UsageLimitEpisode,
 * } from './types.d.ts'
 */
/** @import { UsageLimit } from '#providers/types.d.ts' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */

/** A choice of the menu a CLI opens on a usage limit. */
const LIMIT_CHOICE = /\bwait for limit to reset\b/iu;

/**
 * The menu holds neither a draft nor an approval, so a restart may clear it.
 * Its options are those of the menu that is open, so one quoted above another
 * dialog does not count.
 *
 * @param {Partial<PanePrompt> | null} [prompt] - The open menu
 * @returns {boolean} Whether it is the one a usage limit opens
 */
export const limitMenu = prompt =>
  prompt?.id === CLAUDE_LIMIT_MENU &&
  Boolean(prompt.options?.some(option => LIMIT_CHOICE.test(option)));

/**
 * Minutes or hours and minutes, for an alert.
 *
 * @param {number} ms - A duration
 * @returns {string} "45 min" or "3 h 20 min"
 */
const duration = ms => {
  const minutes = Math.round(ms / 60_000);

  return minutes < 60
    ? `${minutes} min`
    : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

/**
 * When a paused orchestrator is retried: at its reset, or an hour after the
 * notice when it gave none still ahead.
 *
 * @param {UsageLimitEpisode} episode - The pause
 * @returns {number} The time
 */
export const retryAt = episode =>
  episode.retryAt ??
  episode.resetsAt ??
  episode.since + USAGE_LIMIT_FALLBACK_MS;

/**
 * What a refusal says of when work goes on. A provider can still refuse just
 * after the reset it announced, which then is no reset to wait for.
 *
 * @param {UsageLimit} limited - The notice
 * @param {number} now - The current time
 * @returns {UsageLimit & { retryAt: number }} The notice and the next try
 */
const refusal = (limited, now) => ({
  ...limited,
  resetsAt: (limited.resetsAt ?? 0) > now ? limited.resetsAt : null,
  retryAt: cooldownUntil(limited, now),
});

/**
 * What a notice changes in the pause. A notice still on screen must not move a
 * reset it gives as a delay or a time of day. Once the retry left the prompt,
 * the same words are a new refusal, unless a session that just restarted shows
 * them in its history.
 *
 * @param {GuardState & { usageLimit: UsageLimitEpisode }} state - The guard
 * state
 * @param {PaneObservation} observation - What the session shows
 * @param {number} now - The current time
 * @returns {Partial<UsageLimitEpisode>} The new reset, or nothing
 */
const newerNotice = (state, { limited, busy, stuckInput }, now) => {
  const { usageLimit: episode, lastRestartAt } = state;
  const retried =
    episode.retriedFor === retryAt(episode) &&
    !stuckInput &&
    now - lastRestartAt >= STARTING_GRACE_MS;

  return !limited || busy || (limited.text === episode.text && !retried)
    ? {}
    : refusal(limited, now);
};

/**
 * Whether a headless orchestrator's wakes wait: paused on a usage limit whose
 * retry is not due yet.
 *
 * @param {UsageLimitEpisode | null} episode - The pause, if any
 * @param {number} now - The current time
 * @returns {boolean} True while wakes wait
 */
export const holdsWakes = (episode, now) =>
  episode !== null && now < retryAt(episode);

/**
 * Starts a usage-limit pause on a notice, or follows one: a newer notice
 * updates its reset, and busy for a few ticks in a row or tokens spent end it.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {PaneObservation} observation - What the session shows
 * @param {{ now: number, settings: GuardSettings }} input - The current time
 * and the guard settings
 * @returns {GuardAction | null} The pause or restored alert, if one is due
 */
export const trackUsageLimit = (state, observation, { now, settings }) => {
  const episode = state.usageLimit;
  const limited = observation.limited ?? null;
  if (!episode) {
    if (!limited || observation.busy) {
      return null;
    }

    const refused = refusal(limited, now);
    state.usageLimit = {
      ...refused,
      since: now,
      retriedFor: null,
      busyTicks: 0,
    };

    return settings.usageLimitAlert
      ? {
          type: 'alert',
          kind: 'orchestrator.usage_limited',
          details: { resetsAt: refused.resetsAt },
          level: 'warn',
          broadcast: true,
          text: `The orchestrator is paused: its provider's usage limit was reached ("${limited.text}"). It resets ${describeReset(refused.resetsAt)}. Running jobs keep going, and messages are saved for when it resumes.`,
        }
      : null;
  }

  const busyTicks = observation.busy ? episode.busyTicks + 1 : 0;
  if (observation.activity || busyTicks >= USAGE_RESTORED_BUSY_TICKS) {
    state.usageLimit = null;
    state.lastActivityAt = now;
    state.nudgesInRow = 0;
    state.awaitingSince = null;

    return settings.usageLimitAlert
      ? {
          type: 'alert',
          kind: 'orchestrator.usage_restored',
          level: 'info',
          broadcast: true,
          text: `The orchestrator is working again after a ${duration(now - episode.since)} pause on its usage limit.`,
        }
      : null;
  }

  const newer = newerNotice(
    { ...state, usageLimit: episode },
    observation,
    now
  );
  state.usageLimit = { ...episode, ...newer, busyTicks };

  return null;
};

/**
 * Ends a pause that no longer applies, as on another account, with its alert.
 *
 * @param {OrchestratorRuntime} runtime - The orchestrator
 * @returns {Promise<void>}
 */
export const dropPause = async runtime => {
  if (runtime.guard.usageLimit) {
    runtime.guard.usageLimit = null;
    await endAlerts(
      runtime,
      'orchestrator.usage_limited',
      'No longer held back by this limit'
    );
  }
};

/**
 * The pause as the status shows it.
 *
 * @param {UsageLimitEpisode | null} episode - The pause, if any
 * @returns {UsageLimited | null} Its notice, reset and start
 */
export const usageLimitedOf = episode =>
  episode
    ? { text: episode.text, resetsAt: episode.resetsAt, since: episode.since }
    : null;
