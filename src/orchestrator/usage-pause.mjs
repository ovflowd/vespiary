import { CLAUDE_LIMIT_MENU } from '#providers/claude/constants.mjs';
import {
  cooldownUntil,
  describeReset,
  USAGE_LIMIT_FALLBACK_MS,
} from '#providers/limits.mjs';

import { STARTING_GRACE_MS, USAGE_RESTORED_TICKS } from './constants.mjs';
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

/** The alert that the orchestrator waits for a reset. */
export const PAUSED = 'orchestrator.usage_limited';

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
 * Whether a notice can be the one an old conversation ended with, which shows
 * until the first prompt of the session that continues it lands.
 *
 * @param {GuardState} state - The guard state
 * @param {number} now - The current time
 * @returns {boolean} True while it says nothing about the account
 */
const showsHistory = ({ continuedAt }, now) =>
  now - continuedAt < STARTING_GRACE_MS;

/**
 * What a notice changes in the pause. A notice still on screen must not move a
 * reset it gives as a delay or a time of day. Once the retry left the prompt,
 * the same words are a new refusal.
 *
 * @param {GuardState & { usageLimit: UsageLimitEpisode }} state - The guard
 * state
 * @param {PaneObservation} observation - What the session shows
 * @param {number} now - The current time
 * @returns {Partial<UsageLimitEpisode>} The new reset, or nothing
 */
const newerNotice = (state, { limited, busy, stuckInput }, now) => {
  const { usageLimit: episode } = state;
  const retried =
    episode.retriedFor === retryAt(episode) &&
    !stuckInput &&
    !showsHistory(state, now);

  return !limited || busy || (limited.text === episode.text && !retried)
    ? {}
    : refusal(limited, now);
};

/**
 * Whether the retry left the prompt and what stands above it is no refusal. A
 * CLI that counts no tokens can answer between two passes.
 *
 * @param {UsageLimitEpisode} episode - The pause
 * @param {PaneObservation} observation - What the session shows
 * @returns {boolean} True when the provider takes prompts again
 */
const answersRetry = (episode, { ready, limited, draft, stuckInput }) =>
  episode.retriedFor === retryAt(episode) &&
  Boolean(ready) &&
  !limited &&
  !draft &&
  !stuckInput;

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
 * Says that a pause is over.
 *
 * @param {UsageLimitEpisode} episode - The pause
 * @param {number} now - The current time
 * @returns {Extract<GuardAction, { type: 'alert' }>} The alert
 */
const restoredAlert = ({ since }, now) => ({
  type: 'alert',
  kind: 'orchestrator.usage_restored',
  level: 'info',
  broadcast: true,
  text: `The orchestrator is working again after a ${duration(now - since)} pause on its usage limit.`,
});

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
    if (!limited || observation.busy || showsHistory(state, now)) {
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
          kind: PAUSED,
          details: { resetsAt: refused.resetsAt },
          level: 'warn',
          broadcast: true,
          text: `The orchestrator is paused: its provider's usage limit was reached ("${limited.text}"). It resets ${describeReset(refused.resetsAt)}. Running jobs keep going, and messages are saved for when it resumes.`,
        }
      : null;
  }

  const busyTicks = observation.busy ? episode.busyTicks + 1 : 0;
  const answeredTicks = answersRetry(episode, observation)
    ? (episode.answeredTicks ?? 0) + 1
    : 0;
  const ticks = Math.max(busyTicks, answeredTicks);
  if (observation.activity || ticks >= USAGE_RESTORED_TICKS) {
    state.usageLimit = null;
    state.lastActivityAt = now;
    state.nudgesInRow = 0;
    state.awaitingSince = null;

    return settings.usageLimitAlert ? restoredAlert(episode, now) : null;
  }

  const newer = newerNotice(
    { ...state, usageLimit: episode },
    observation,
    now
  );
  state.usageLimit = { ...episode, ...newer, busyTicks, answeredTicks };

  return null;
};

/**
 * Ends a pause that no longer applies, with its alert.
 *
 * @param {OrchestratorRuntime} runtime - The orchestrator
 * @returns {Promise<void>}
 */
export const dropPause = async runtime => {
  if (runtime.guard.usageLimit) {
    runtime.guard.usageLimit = null;
    await runtime.publishUsageLimit();
    await endAlerts(runtime, PAUSED, 'No longer held back by this limit');
  }
};

/**
 * The login that was refused is left or replaced, so its pause is over. Everyone
 * who heard of it hears that work goes on.
 *
 * @param {OrchestratorRuntime} runtime - The orchestrator
 * @returns {Promise<void>}
 */
export const endPause = async runtime => {
  const { usageLimit } = runtime.guard;
  await dropPause(runtime);
  if (usageLimit?.announced) {
    await runtime.raise(restoredAlert(usageLimit, runtime.clock.now()));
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
