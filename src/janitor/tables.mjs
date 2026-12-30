import { DAY_MS } from '#core/constants.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { JanitorPass, PrunedRows } from './types.d.ts' */

/** @typedef {Settings['janitor']} JanitorSettings */

/**
 * The shared tables the leader prunes: the service that owns each, its
 * retention setting or fixed days, and how a dry run names what it would delete.
 */
const TABLES = /** @type {const} */ ([
  {
    name: 'tunnelSessions',
    service: 'tunnelSessions',
    setting: 'eventRetentionDays',
    rows: 'tunnel sessions (also capped at 5000 per node)',
  },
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
  {
    name: 'checkHistory',
    service: 'checkHistory',
    days: 90,
    rows: 'check results (also capped at 24 landed commits per step and branch)',
  },
]);

/**
 * Deletes the oldest events beyond `eventMaxRows`, after those past their
 * retention.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {JanitorSettings} settings - The janitor settings
 * @returns {Promise<number>} How many events were deleted
 */
const trimEvents = (pass, settings) =>
  pass.services.eventsLog.trim(settings.eventMaxRows);

/**
 * Deletes event, sample and audit rows past their retention, and events
 * beyond the most kept (shared tables:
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
    const days = 'days' in table ? table.days : settings[table.setting];
    const entry = { what: table.name, path: table.name, bytes: 0 };
    if (!pass.apply) {
      pass.record({
        ...entry,
        done: false,
        note: `would delete ${table.rows} older than ${days}d${table.name === 'events' ? ` or beyond the newest ${settings.eventMaxRows}` : ''}`,
      });
      continue;
    }

    const rows = await pass.services[table.service].prune(
      pass.now - days * DAY_MS
    );
    let extra = 0;

    if (table.name === 'events') {
      extra = await trimEvents(pass, settings);
    }

    pruned[table.name] = rows + extra;
    pass.record({
      ...entry,
      done: true,
      note: `${rows} rows older than ${days}d${extra ? `, ${extra} beyond the newest ${settings.eventMaxRows}` : ''}`,
    });
  }

  return pruned;
};
