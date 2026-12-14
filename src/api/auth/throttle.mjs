import { MINUTE_MS } from '#core/constants.mjs';
import { VespiaryError } from '#core/errors.mjs';

/** @import { FailureThrottle, FailureThrottleOptions } from './types.d.ts' */

/**
 * Refuses with the time until the oldest failure leaves the window.
 *
 * @param {number[]} times - The failures that reached the cap
 * @param
 * {{ clock: FailureThrottleOptions['clock'], windowMs: number, what: string }}
 * settings - The clock, the window and what is being counted
 * @returns {never} Never returns: it always throws
 */
const refuse = (times, { clock, windowMs, what }) => {
  const now = clock.now();
  const retryInMin = Math.ceil(
    ((times[0] ?? now) + windowMs - now) / MINUTE_MS
  );

  throw new VespiaryError(
    'E_RATE_LIMITED',
    `too many failed ${what}: try again in ${retryInMin} min`
  );
};

/**
 * Caps failed guesses of a short secret such as the setup code, on top of the
 * per-minute rate limit: per client, so a stranger's few wrong guesses cannot
 * lock the owner out of their own setup, and in all, ten times higher, so
 * guessing from many addresses at once stops too. It remembers at most
 * `maxClients` clients, the least recently failed ones going first: past
 * that, an address gets no more than the overall cap allows.
 *
 * @param {FailureThrottleOptions} options - The clock, caps and window
 * @returns {FailureThrottle} The throttle
 */
export const createFailureThrottle = ({
  clock,
  limit = 20,
  totalLimit = limit * 10,
  windowMs = 15 * MINUTE_MS,
  maxClients = 10_000,
  what = 'attempts',
}) => {
  const settings = { clock, windowMs, what };

  /** @type {Map<string, number[]>} */
  const failures = new Map();

  /** @type {number[]} */
  let total = [];

  /**
   * Drops failure times older than the window.
   *
   * @param {number[]} times - Failure times, oldest first
   * @returns {number[]} The times inside the window
   */
  const within = times => {
    const since = clock.now() - windowMs;

    return times.filter(at => at > since);
  };

  /**
   * A client's failures inside the window, forgetting it when there are none.
   *
   * @param {string} key - The client
   * @returns {number[]} Its recent failure times
   */
  const recent = key => {
    const kept = within(failures.get(key) ?? []);

    if (kept.length === 0) {
      failures.delete(key);
    } else {
      failures.set(key, kept);
    }

    return kept;
  };

  return {
    /**
     * Throws E_RATE_LIMITED while this client, or every client together, has
     * reached the cap.
     *
     * @param {string} key - The client
     * @returns {void}
     */
    check(key) {
      const current = recent(key);

      if (current.length >= limit) {
        refuse(current, settings);
      }

      total = within(total);

      if (total.length >= totalLimit) {
        refuse(total, settings);
      }
    },

    /**
     * Counts a failure for a client, evicting the least recently failed
     * client when full.
     *
     * @param {string} key - The client
     * @returns {void}
     */
    fail(key) {
      const current = recent(key);

      // Re-inserting moves the client to the end of the Map's order.
      failures.delete(key);

      if (failures.size >= maxClients) {
        const oldest = failures.keys().next().value;

        if (oldest !== undefined) {
          failures.delete(oldest);
        }
      }

      failures.set(key, [...current, clock.now()]);
      total = [...within(total), clock.now()];
    },

    /**
     * Forgets every failure.
     *
     * @returns {void}
     */
    reset() {
      failures.clear();
      total = [];
    },
  };
};
