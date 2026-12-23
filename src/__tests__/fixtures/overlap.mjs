import { waitUntil } from './wait.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

/**
 * Runs `first` in a transaction that commits only once `second`, started from
 * outside it, waits for it: on PostgreSQL `second` has then read what it reads
 * without a lock, so it still sees the state before `first`.
 *
 * @param {TestServices} t - The services
 * @param {() => Promise<unknown>} first - The first request
 * @param {() => Promise<unknown>} second - The one that overlaps it
 * @returns {Promise<any>} How `second` settled
 */
export const overlap = async ({ services, store }, first, second) => {
  const written = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const running = services.kv.transaction(async () => {
    await first();
    let session;
    if (store.driver === 'postgres') {
      session = await store.get('SELECT pg_backend_pid() AS pid');
    }
    written.resolve(session);
    await waiting.promise;
  });
  const session = await written.promise;
  const overlapping = Promise.allSettled([second()]);
  try {
    if (session) {
      await waitUntil(
        () =>
          store.get(
            'SELECT pid FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid))',
            [session.pid]
          ),
        { what: 'the second request to wait for the first' }
      );
    }
  } finally {
    waiting.resolve(undefined);
    await running;
  }
  const [outcome] = await overlapping;
  return outcome;
};
