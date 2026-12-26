import { HOUR_MS, MINUTE_MS, SECOND_MS } from '#core/constants.mjs';

/** Stop following an active run after this long. */
export const CI_DEADLINE_MS = 2 * HOUR_MS;
/** Look for a new branch tip between runs. */
export const CI_DISCOVERY_MS = 5 * MINUTE_MS;
/** Allow workflows time to appear after a push. */
export const CI_REGISTRATION_MS = 10 * MINUTE_MS;
/** Consecutive failures before suggesting manual intervention. */
export const CI_FAILURE_THRESHOLD = 3;
/** Poll new runs more frequently before switching to discovery cadence. */
export const CI_INITIAL_POLLS_MS = [15 * SECOND_MS, MINUTE_MS];
export const CI_TICK_MS = 5 * SECOND_MS;
