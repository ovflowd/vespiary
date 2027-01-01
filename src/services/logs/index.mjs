import { bindOperations } from '#core/operations.mjs';
import { AUDIT_ACTIONS } from '#web/lib/audit-actions.mjs';

import { clampLimit } from '../pagination.mjs';
import { readAudit } from './audit.mjs';
import { cursorOf, newestFirst, parseCursor } from './cursor.mjs';
import { readEvents } from './query.mjs';
import { safeLogData } from './redaction.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { LogEntry, LogQuery, ServiceDeps, Subject } from '../types.d.ts' */
/** @import { BoundOperations } from '../types.d.ts' */

/** The entries one page holds by default, and at most. */
export const LOG_PAGE = 50;
export const MAX_LOG_PAGE = 200;

/**
 * Records an event written for the log alone (a tunnel going down, a janitor
 * pass, a daemon error), its data made safe first.
 *
 * @param {ServiceDeps} deps - The transactor
 * @param {string} type - The event type
 * @param {{ subject?: Subject | null, data?: Record<string, unknown> }}
 * [options] - What it is about, and its data
 * @returns {Promise<VespiaryEvent>} The event
 */
const record = ({ tx }, type, options = {}) =>
  tx.append(type, options.subject ?? null, safeLogData(options.data ?? {}));

/**
 * What to read of the audit log for a page that has its events. With as many
 * events as fit, no older audit entry can be on it, and looking for one could
 * read the whole audit log.
 *
 * @param {LogQuery} query - The filters
 * @param {LogEntry[]} events - The events, newest first
 * @param {number} batch - How many entries the page takes
 * @returns {LogQuery} The filters for the audit log
 */
const besideEvents = (query, events, batch) =>
  events.length === batch ? { ...query, since: events.at(-1)?.at } : query;

/**
 * One page of the log: events and, with `includeAudit`, audit entries,
 * merged newest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param {LogQuery} [query] - Filters, the page size and its cursor
 * @returns {Promise<{ entries: LogEntry[], next: string | null }>} The
 * entries, and the cursor of the next page when there is one
 */
const list = async (deps, query = {}) => {
  const limit = clampLimit(query.limit, LOG_PAGE, MAX_LOG_PAGE);
  let cursor = parseCursor(query.before);
  const text = query.q?.toLowerCase();
  let batch = limit + 1;
  /** @type {LogEntry[]} */
  const entries = [];

  // A raw match inside a secret must not produce an entry or a next cursor.
  for (;;) {
    const events = await readEvents(deps, query, cursor, batch);
    const audit = await readAudit(
      deps,
      besideEvents(query, events, batch),
      cursor,
      batch
    );
    const merged = [...events, ...audit].toSorted(newestFirst);
    const page = merged.slice(0, batch);
    for (const entry of page) {
      if (
        text &&
        ![
          entry.type,
          JSON.stringify(entry.data),
          entry.actor?.name,
          ...(entry.source === 'audit'
            ? [entry.subject?.id, AUDIT_ACTIONS.get(entry.type)]
            : []),
        ].some(field => field?.toLowerCase().includes(text))
      ) {
        continue;
      }
      const last = entries.at(-1);
      if (last && entries.length === limit) {
        return { entries, next: cursorOf(last) };
      }
      entries.push(entry);
    }
    const last = page.at(-1);
    if (!last || page.length < batch) {
      return { entries, next: null };
    }
    cursor = parseCursor(cursorOf(last));
    // Entries fell out, so the next ones may as well.
    batch = MAX_LOG_PAGE;
  }
};

/**
 * The log: events and audit entries read as one list, and events written
 * for it alone.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @returns {BoundOperations<{ list: typeof list, record: typeof record }>} The
 * bound log operations
 */
export const createLogsService = deps => bindOperations(deps, { list, record });
