import { setTimeout as delay } from 'node:timers/promises';

import { createClock, createStoreClock } from '#core/clock.mjs';
import { markNewStore } from '#services/private-history.mjs';
import { StoreAway, storeReason } from '#store/errors.mjs';
import { pingStore, readStoreTime } from '#store/index.mjs';
import { assertNotLeftBehind } from '#store/left-behind.mjs';
import { migrate } from '#store/migrate.mjs';

import { CLOCK_WARN_MS, STORE_RETRY_MS, STORE_WAIT_MS } from './constants.mjs';

/** @import { Logger } from 'pino' */
/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Paths, StoreClock } from '#core/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */

/**
 * The store's clock for a postgres store, which every member shares; null
 * for sqlite, where the local clock is the only one.
 *
 * @param {Store} store - The opened store
 * @returns {StoreClock | null} The store clock
 */
export const storeClockFor = store => {
  if (store.driver !== 'postgres') {
    return null;
  }

  return createStoreClock({
    base: createClock(),
    /**
     * Reads the store's current time.
     *
     * @returns {Promise<number>} The time in ms
     */
    read: () => readStoreTime(store),
  });
};

/**
 * Waits until the database answers, for one that starts beside the daemon.
 *
 * @param {Store} store - The opened store
 * @param {Logger} log - The daemon log
 * @returns {Promise<void>}
 */
const waitForStore = async (store, log) => {
  const deadline = performance.now() + STORE_WAIT_MS;

  for (;;) {
    try {
      await pingStore(store);

      return;
    } catch (error) {
      if (!(error instanceof StoreAway) || performance.now() > deadline) {
        throw error;
      }

      log.warn(
        `waiting for the database, which does not answer: ${storeReason(error)}`
      );
    }

    await delay(STORE_RETRY_MS);
  }
};

/**
 * Applies migrations and aligns with the store's clock, once the store
 * answers.
 *
 * @param {Store} store - The opened store
 * @param {StoreClock | null} storeClock - The store clock, if shared
 * @param {Logger} log - The daemon log
 * @param {{ config: BootstrapConfig, paths: Paths }} node - The node, whose
 * data folder tells whether this database may be taken
 * @returns {Promise<void>}
 */
export const prepareStore = async (
  store,
  storeClock,
  log,
  { config, paths }
) => {
  await waitForStore(store, log);
  // Before anything is written: an empty one may be the wrong one.
  await assertNotLeftBehind(config.store, paths.home);

  const applied = await migrate(store, { log });
  await markNewStore(store, applied);

  if (applied.length > 0) {
    log.info({ migrations: applied }, 'applied migrations');
  }

  if (!storeClock) {
    return;
  }

  const offsetMs = await storeClock.sync();

  if (Math.abs(offsetMs) > CLOCK_WARN_MS) {
    log.warn({ offsetMs }, "this node's clock is off from the store's");
  }
};
