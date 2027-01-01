import { setTimeout as sleep } from 'node:timers/promises';

import { AWAY_RETRY_MS } from './constants.mjs';
import { isStoreAway } from './errors.mjs';

/** @import { Logger } from 'pino' */

/**
 * Runs a task that nobody would ask for again, once more after each pause while
 * the database is away.
 *
 * @template T
 * @param {() => Promise<T>} task - The task, which may run more than once
 * @param {{ log: Logger, failure: string, wanted?: () => boolean }} options
 * - Where the first failure is logged, what is said of it, and whether the task
 * is still wanted after a pause
 * @returns {Promise<T>} What the task returned; rejects with any other failure,
 * and with the last one when it is not wanted any more
 */
export const untilStoreAnswers = async (
  task,
  { log, failure, wanted = () => true }
) => {
  let away;

  do {
    try {
      const result = await task();

      return result;
    } catch (error) {
      if (!isStoreAway(error)) {
        throw error;
      }

      if (!away) {
        log.warn(
          { err: error },
          `${failure}; trying until the database answers`
        );
      }

      away = error;
    }

    await sleep(AWAY_RETRY_MS, undefined, { ref: false });
  } while (wanted());

  throw away;
};
