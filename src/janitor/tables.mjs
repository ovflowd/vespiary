import { DAY_MS } from '#core/constants.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { JanitorPass, PrunedRows } from './types.d.ts' */

/** @typedef {Settings['janitor']} JanitorSettings */

/**
 * The shared tables the leader prunes: the service that owns each, its
 * retention setting, and how a dry run names what it would delete.
 */
const TABLES = /** @type {const} */ ([
  {
    name: 'events',
    service: 'eventsLog',
    setting: 'eventRetentionDays',
    rows: 'events',
  },
  {
    name: 'samples',
    service: 'samples',
    setting: 'sampleRetentionDays',
    rows: 'samples',
  },
  {
    name: 'audit',
    service: 'audit',
    setting: 'auditRetentionDays',
    rows: 'audit rows',
  },
]);

/**
 * Deletes event, sample and audit rows past their retention (shared tables:
 * only the leader runs this).
 *
 * @param {JanitorPass} pass - The running pass
 * @param {JanitorSettings} settings - The janitor settings
 * @returns {Promise<PrunedRows>} The rows deleted per table, null each in a dry
 * run
 */
export const pruneTables = async (pass, settings) => {
  /** @type {PrunedRows} */
  const pruned = { events: null, samples: null, audit: null };
  for (const table of TABLES) {
    const days = settings[table.setting];
    const entry = { what: table.name, path: table.name, bytes: 0 };
    if (!pass.apply) {
      pass.record({
        ...entry,
        done: false,
        note: `would delete ${table.rows} older than ${days}d`,
      });
      continue;
    }

    const rows = await pass.services[table.service].prune(
      pass.now - days * DAY_MS
    );
    pruned[table.name] = rows;
    pass.record({
      ...entry,
      done: true,
      note: `${rows} rows older than ${days}d`,
    });
  }

  return pruned;
};
