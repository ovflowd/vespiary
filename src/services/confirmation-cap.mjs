import { DEFAULT_CONFIRM_MINUTES } from '#config/constants.mjs';
import { MINUTE_MS } from '#core/constants.mjs';

/** @import { ServiceDeps, SettingsEntry } from './types.d.ts' */

/**
 * Cuts the confirmations already given to the shorter of the old and the new
 * window, in the write that changes it: a window made longer again must bring
 * back none that a shorter one ended.
 *
 * @param {Pick<ServiceDeps, 'store'>} deps - The store, in that write
 * @param {SettingsEntry} was - The section as it was
 * @param {SettingsEntry} now - The one just stored, of any section
 * @returns {Promise<void>}
 */
export const capConfirmations = async ({ store }, was, now) => {
  const [before, after] = [was, now].map(
    ({ value }) => /** @type {any} */ (value).confirmationMinutes
  );

  // Only `dashboard` has a window.
  if (before === after) {
    return;
  }

  const cap = Math.min(before, after) * MINUTE_MS;

  // A session from before this was kept had the default of its time.
  await store.run(
    `UPDATE web_sessions SET confirmed_until = created_at + ?
     WHERE COALESCE(confirmed_until, created_at + ?) > created_at + ?`,
    [cap, DEFAULT_CONFIRM_MINUTES * MINUTE_MS, cap]
  );
};
