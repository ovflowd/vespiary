import { HOUR_MS } from '#core/constants.mjs';

/** @import { Services } from '#services/types.d.ts' */

/**
 * Use the current dashboard policy when starting or renewing a session.
 * @param {Services['settings']} settings - Live settings
 * @returns {Promise<number>} Session lifetime in milliseconds
 */
export const dashboardSessionTtlMs = async settings => {
  const dashboard = await settings.get('dashboard');

  return dashboard.sessionTtlHours * HOUR_MS;
};
