import { MINUTE_MS } from '#core/constants.mjs';

/** @import {ServiceDeps} from './types.d.ts' */

const MIN_INTERVAL = 30000;

/**
 * Reserve a credential and a provider slot together across daemons. A
 * crashed worker releases its slot after the eight-second HTTP timeout.
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} provider - Provider name
 * @param {string} generation - Stored fingerprint or login generation
 * @param {{interval:number,concurrency:number}} limits - Scheduled minutes and provider call cap
 */
export const reserveUsage = (
  { tx, store, clock },
  provider,
  generation,
  { interval, concurrency }
) =>
  tx.run(
    async () => {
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
          attemptedAt: Number(prior.attempted_at),
          error: prior.error ?? undefined,
        };
      }
      const active = await store.get(
        'SELECT COUNT(*) AS total FROM usage_refresh WHERE provider = ? AND busy_until > ?',
        [provider, now]
      );
      if (Number(active?.total) >= concurrency) {
        return { status: 'backoff' };
      }
      await store.run(
        `INSERT INTO usage_refresh (provider, generation, attempted_at, next_at, busy_until, failures)
         VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT (provider, generation) DO UPDATE SET
         attempted_at = excluded.attempted_at, next_at = excluded.next_at, busy_until = excluded.busy_until`,
        [...key, now, now + MIN_INTERVAL, now + MIN_INTERVAL]
      );
      /**
       * @param {string} [error] - Safe failure message
       * @param {number} [retry] - Retry-After delay
       */
      const finish = async (error, retry = 0) => {
        const failures = error ? Number(prior?.failures ?? 0) + 1 : 0;
        const delay = error
          ? Math.max(retry, Math.min(60, 2 ** failures) * MINUTE_MS)
          : MIN_INTERVAL;
        await store.run(
          `UPDATE usage_refresh SET next_at = ?, busy_until = 0, failures = ?, error = ?
           WHERE provider = ? AND generation = ? AND attempted_at = ?`,
          [
            Math.min(Number.MAX_SAFE_INTEGER, clock.now() + delay),
            failures,
            error ?? null,
            ...key,
            now,
          ]
        );
      };
      return { finish, attemptedAt: now };
    },
    { serializable: true }
  );
