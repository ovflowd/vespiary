/** @import { JanitorAction, JanitorPass } from './types.d.ts' */

/**
 * Runs a cleaning action when the pass applies and records the outcome: done
 * when it ran or would run, kept with the error when it failed.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {Omit<JanitorAction, 'done'> & { keptBytes?: number }} action - What
 * the action is, and the bytes reported if it fails
 * @param {() => Promise<void>} run - Performs it
 * @returns {Promise<boolean>} True unless it failed
 */
export const perform = async (pass, { keptBytes, ...action }, run) => {
  if (pass.apply) {
    try {
      await run();
    } catch (error) {
      pass.record({
        ...action,
        bytes: keptBytes ?? action.bytes,
        done: false,
        note: `kept: ${/** @type {Error} */ (error).message}`,
      });

      return false;
    }
  }

  pass.record({ ...action, done: true });

  return true;
};

/**
 * Records an item the pass leaves alone, and why.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {Omit<JanitorAction, 'done'>} action - What was kept, and why
 * @returns {void}
 */
export const keep = (pass, action) => {
  pass.record({ ...action, done: false });
};
