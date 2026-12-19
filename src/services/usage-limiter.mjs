import { MINUTE_MS } from '#core/constants.mjs';
import { parseJsonOrNull } from '#core/text.mjs';

import {
  mergeUsageWindows,
  storedWindowsSchema,
  windowActive,
} from './usage-windows.mjs';

/** @import {ObservedWindow} from '#providers/types.d.ts' */
/** @import {ServiceDeps} from './types.d.ts' */

const MIN_INTERVAL = 30000;

/**
 * @param {unknown} reading - Stored quota response
 * @param {number} now - Refresh time
 * @returns {ObservedWindow[] | undefined} Still applicable observations
 */
const readWindows = (reading, now) => {
  const parsed = storedWindowsSchema.safeParse(
    parseJsonOrNull(String(reading))
  );
  return parsed.data?.filter(window => windowActive(window, now));
};

/**
 * Seed a newly attached label without reserving a provider call.
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} provider - Provider name
 * @param {string} generation - Full credential fingerprint
 */
export const sharedWindows = async ({ store, clock }, provider, generation) => {
  const prior = await store.get(
    'SELECT reading FROM usage_refresh WHERE provider = ? AND generation = ?',
    [provider, generation]
  );
  return readWindows(prior?.reading, clock.now());
};

/**
 * Bind the write to this attempt so a late reply cannot replace a newer one.
 * @param {ServiceDeps} deps - Store and clock
 * @param {string[]} key - Provider and generation
 * @param {number} now - Reservation time
 * @param {import('#store/types.d.ts').Row | undefined | null} prior - Previous attempt
 */
const completeReservation = ({ store, clock }, key, now, prior) => {
  /**
   * @param {ObservedWindow[]} [windows] - Successful observations
   * @param {string} [error] - Safe failure message
   * @param {number} [retry] - Retry-After delay
   */
  return async (windows, error, retry = 0) => {
    const finishedAt = clock.now();
    const known = readWindows(prior?.reading, finishedAt);
    const merged =
      windows?.length && !error
        ? mergeUsageWindows(known ?? [], windows, finishedAt, true)
        : known;
    const failures = error ? Number(prior?.failures ?? 0) + 1 : 0;
    const delay = error
      ? Math.max(retry, Math.min(60, 2 ** failures) * MINUTE_MS)
      : MIN_INTERVAL;
    await store.run(
      `UPDATE usage_refresh SET next_at = ?, busy_until = 0, failures = ?, error = ?, reading = COALESCE(?, reading)
       WHERE provider = ? AND generation = ? AND attempted_at = ?`,
      [
        Math.min(Number.MAX_SAFE_INTEGER, finishedAt + delay),
        failures,
        error ?? null,
        merged?.length && !error ? JSON.stringify(merged) : null,
        ...key,
        now,
      ]
    );
    return merged;
  };
};

/**
 * Reserve a credential and a provider slot together across daemons. A
 * crashed worker releases its slot after the eight-second HTTP timeout.
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} provider - Provider name
 * @param {string} generation - Stored fingerprint or login generation
 * @param {{interval:number,concurrency:number}} limits - Scheduled minutes and provider call cap
 */
export const reserveUsage = (
  deps,
  provider,
  generation,
  { interval, concurrency }
) =>
  deps.tx.run(
    async () => {
      const { store, clock } = deps;
      const now = clock.now();
      const key = [provider, generation];
      const prior = await store.get(
        'SELECT * FROM usage_refresh WHERE provider = ? AND generation = ?',
        key
      );
      if (
        prior &&
        (Number(prior.next_at) > now ||
          Number(prior.attempted_at) + interval * MINUTE_MS > now)
      ) {
        return {
          status: prior.error ? 'backoff' : 'recent',
          windows: readWindows(prior.reading, now),
          error: prior.error ?? undefined,
        };
      }
      const active = await store.get(
        'SELECT COUNT(*) AS total FROM usage_refresh WHERE provider = ? AND busy_until > ?',
        [provider, now]
      );
      if (Number(active?.total) >= concurrency) {
        return { status: 'backoff', windows: readWindows(prior?.reading, now) };
      }
      await store.run(
        `INSERT INTO usage_refresh (provider, generation, attempted_at, next_at, busy_until, failures)
         VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT (provider, generation) DO UPDATE SET
         attempted_at = excluded.attempted_at, next_at = excluded.next_at, busy_until = excluded.busy_until`,
        [...key, now, now + MIN_INTERVAL, now + MIN_INTERVAL]
      );
      return { finish: completeReservation(deps, key, now, prior) };
    },
    { serializable: true }
  );
