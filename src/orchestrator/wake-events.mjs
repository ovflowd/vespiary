import { holdsWakes } from './guard.mjs';
import { wakePrompt } from './headless.mjs';
import { withRequestWake } from './messages.mjs';

/** @import { HeadlessDriver } from './headless-driver.mjs' */

/**
 * A guard tick can submit decisions while events are being debounced.
 * @param {HeadlessDriver} driver - Active session
 * @param {string[]} queue - Events awaiting delivery
 * @returns {Promise<void>}
 */
export const flushEvents = async (driver, queue) => {
  const { runtime } = driver;
  try {
    await runtime.serial(async () => {
      if (runtime.session?.mode !== 'headless' || runtime.manualStop) {
        queue.length = 0;
        return;
      }
      if (
        !runtime.active ||
        driver.running ||
        holdsWakes(runtime.guard.usageLimit, runtime.clock.now())
      ) {
        return;
      }

      // Ordinary events carry no caller data. Re-read pending work so both drivers
      // use the same batching, eligibility, and exact delivery receipts.
      const messages = queue.splice(0).filter(Boolean);
      if (messages.length) {
        const { requests } = await runtime.gatherPending();
        driver.startTurn(
          wakePrompt([withRequestWake(requests, messages.join('\n\n'))]),
          'event',
          [],
          requests
        );
      } else {
        await driver.tick();
      }
    });
  } catch (err) {
    runtime.log.error({ err }, 'headless wake failed');
  }
};
