import { VespiaryError } from "../../core/errors.js";

/**
 * Caps failed guesses of a short secret such as the setup code, on top of the per-minute rate limit: per client, so a
 * stranger's few wrong guesses cannot lock the owner out of their own setup, and in all, ten times higher, so guessing
 * from many addresses at once stops too. It remembers at most `maxClients` clients, the least recently failed ones
 * going first: past that, an address gets no more than the overall cap allows.
 * @param {{ clock: { now: () => number }, limit?: number, totalLimit?: number, windowMs?: number,
 *   maxClients?: number, what?: string }} options
 */
export function createFailureThrottle({
  clock,
  limit = 20,
  totalLimit = limit * 10,
  windowMs = 15 * 60_000,
  maxClients = 10_000,
  what = "attempts",
}) {
  /** @type {Map<string, number[]>} */
  const failures = new Map();
  /** @type {number[]} */
  let total = [];

  /** @param {number[]} times */
  const within = (times) => {
    const since = clock.now() - windowMs;
    return times.filter((at) => at > since);
  };

  /** @param {string} key */
  const recent = (key) => {
    const kept = within(failures.get(key) ?? []);
    if (kept.length === 0) failures.delete(key);
    else failures.set(key, kept);
    return kept;
  };

  /** @param {number[]} times */
  const refuse = (times) => {
    const retryInMin = Math.ceil(((times[0] ?? clock.now()) + windowMs - clock.now()) / 60_000);
    throw new VespiaryError("E_RATE_LIMITED", `too many failed ${what}: try again in ${retryInMin} min`);
  };

  return {
    /**
     * Throws E_RATE_LIMITED while this client, or every client together, has reached the cap.
     * @param {string} key
     */
    check(key) {
      const current = recent(key);
      if (current.length >= limit) refuse(current);
      total = within(total);
      if (total.length >= totalLimit) refuse(total);
    },
    /** @param {string} key */
    fail(key) {
      const current = recent(key);
      failures.delete(key);
      if (failures.size >= maxClients) {
        const oldest = failures.keys().next().value;
        if (oldest !== undefined) failures.delete(oldest);
      }
      failures.set(key, [...current, clock.now()]);
      total = [...within(total), clock.now()];
    },
    reset() {
      failures.clear();
      total = [];
    },
  };
}
