/**
 * Checks an optional command before running tests that need it.
 *
 * @param {() => Promise<unknown>} command - Probe with its own environment and timeout
 * @returns {Promise<boolean>} Whether the probe succeeded
 */
export const commandAvailable = async command => {
  try {
    await command();

    return true;
  } catch {
    return false;
  }
};
