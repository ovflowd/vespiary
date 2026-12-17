import { conflict } from '#core/errors.mjs';

/** @import { Services } from '#services/types.d.ts' */

/** Instance states in which a Codex server may be in the middle of turns. */
const LIVE_STATES = new Set(['starting', 'running', 'degraded', 'stopping']);

/**
 * Whether a write to the `runners` section turns Codex runners off: a
 * replace that leaves `codex.enabled` unset falls back to the default, off.
 *
 * @param {unknown} value - The patch or the new value
 * @param {boolean} replace - Whether it replaces the section
 * @returns {boolean} Whether `codex.enabled` ends up false
 */
const turnsCodexOff = (value, replace) => {
  const codex = /** @type {any} */ (value)?.codex;

  return replace ? codex?.enabled !== true : codex?.enabled === false;
};

/**
 * Refuses turning `runners.codex.enabled` off while a Codex instance runs,
 * unless forced: every instance then stops, and its running turns end, as
 * they do on a stop, a drain or a shrink, which ask first too.
 *
 * @param {Services} services - The services
 * @param {{ section: string, value: unknown, replace: boolean,
 * force: boolean }} write - The section written, the patch or new value,
 * whether it replaces the section, and whether the caller confirmed
 * @returns {Promise<void>}
 */
export const refuseCodexOffWhileLive = async (services, write) => {
  if (
    write.section !== 'runners' ||
    write.force ||
    !turnsCodexOff(write.value, write.replace)
  ) {
    return;
  }

  const current = await services.settings.get('runners');

  if (!current.codex.enabled) {
    return;
  }

  const pools = await services.runners.listPools();
  let live = 0;

  for (const pool of pools) {
    if (pool.kind !== 'codex') {
      continue;
    }

    const slots = await services.runners.listSlots(pool.id);

    live += slots.filter(slot => LIVE_STATES.has(slot.status.state)).length;
  }

  if (live > 0) {
    throw conflict(
      `turning runners.codex.enabled off stops every Codex instance, and Codex turns running on ${live} of them end`,
      { live, confirm: 'force' }
    );
  }
};
