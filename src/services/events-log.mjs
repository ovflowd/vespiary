import { MAIN_ORCHESTRATOR } from '#config/sections/agents.mjs';
import { bindOperations } from '#core/operations.mjs';
import { every, stopTimers } from '#core/schedule.mjs';
import { scrubRecord } from '#core/scrub.mjs';
import { deliveryData, keepActors } from '#services/logs/redaction.mjs';
import { fromJson, num } from '#store/columns.mjs';
import { deleteInSteps, sqlList, whereClause } from '#store/sql.mjs';

import {
  ALERT_VIEWS,
  dismissAlerts,
  endAlerts,
  hasFreshAlert,
  hasOpenAlert,
  sweepAlerts,
  withLifecycle,
} from './alert-lifecycle.mjs';
import { emitRemoteChanges } from './changes.mjs';
import {
  EVENT_LIST_LIMIT,
  EVENT_TAIL_BATCH,
  EVENT_TAIL_INTERVAL_MS,
  MAX_EVENT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  ORCHESTRATOR_STATE_PAGE,
  ORCHESTRATOR_STATE_SCAN,
  RECENT_LIMIT,
} from './constants.mjs';
import { clampLimit } from './pagination.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   EventsLogService,
 *   ServiceDeps,
 *   SqlCondition,
 *   Subject,
 * } from './types.d.ts'
 */
/** @import { BoundOperations } from './types.d.ts' */

/**
 * Mask what an event says, but not who did it.
 *
 * @param {Row} row - Stored event
 * @returns {Record<string, unknown>} Safe event data
 */
const storedData = row => {
  const data = deliveryData(row.type, fromJson(row.data, {}));
  return keepActors(scrubRecord(data), data);
};

/**
 * Maps an `events` row.
 *
 * @param {Row} row - The row
 * @returns {VespiaryEvent} The event
 */
const toEvent = row => ({
  id: Number(row.id),
  at: Number(row.at),
  type: row.type,
  nodeId: row.node_id,
  subjectKind: row.subject_kind ?? null,
  subjectId: row.subject_id ?? null,
  data: storedData(row),
  level: num(row.level),
});

/** @typedef {ServiceDeps & { read: ReturnType<typeof createEventReader> }} ReaderDeps The store and the event reader */

/** Events a reader keeps: the alerts and states one inbox reads, twice. */
const CACHED_EVENTS = 2000;

/**
 * Maps event rows, keeping what it scrubbed: every inbox reads the same few
 * hundred alerts and states again, and scrubbing them costs far more than
 * reading them. An entry only counts while the row still holds its text.
 *
 * @returns {(row: Row) => VespiaryEvent} Maps a row to an event of its own
 */
const createEventReader = () => {
  /** @type {Map<unknown, { raw: string, event: VespiaryEvent }>} */
  const cache = new Map();

  return row => {
    // PostgreSQL parses the column anew each time, so only its text can match.
    const raw =
      typeof row.data === 'string' ? row.data : JSON.stringify(row.data);
    let entry = cache.get(row.id);
    cache.delete(row.id);
    if (entry?.raw !== raw) {
      entry = { raw, event: toEvent(row) };
    }
    cache.set(row.id, entry);
    if (cache.size > CACHED_EVENTS) {
      cache.delete(cache.keys().next().value);
    }
    // Readers mark alerts as resolved on the event they get.
    return { ...entry.event, data: { ...entry.event.data } };
  };
};

/**
 * Whether an event type filter is a prefix (`job.` or `job.*`).
 *
 * @param {string} type - The filter
 * @returns {boolean} True for a prefix filter
 */
const isPrefix = type => type.endsWith('.') || type.endsWith('.*');

/**
 * The condition matching any of the given types or type prefixes.
 *
 * @param {string[] | undefined} types - Exact types and prefixes
 * @returns {SqlCondition} The condition, or nothing without filters
 */
const typeCondition = types => {
  if (!types?.length) {
    return null;
  }

  const exact = types.filter(type => !isPrefix(type));
  const patterns = types
    .filter(isPrefix)
    .map(prefix => `${prefix.replace(/\*$/, '').replaceAll(/[%_]/g, '')}%`);
  const clauses = [
    ...exact.map(() => 'type = ?'),
    ...patterns.map(() => 'type LIKE ?'),
  ];

  return [`(${clauses.join(' OR ')})`, ...exact, ...patterns];
};

/**
 * Persists an event and emits it on the bus (after commit when called
 * inside a transaction).
 *
 * @param {ServiceDeps} deps - The transactor
 * @param {string} type - The event type
 * @param {{ subject?: Subject | null, data?: Record<string, unknown> }}
 * [options] - What the event is about, and its payload
 * @returns {Promise<VespiaryEvent>} The event
 */
const append = ({ tx }, type, options = {}) =>
  tx.append(type, options.subject ?? null, options.data ?? {});

/**
 * Tells open pages to read an area again, for a change that is not audited.
 *
 * @param {ServiceDeps} deps - The transactor
 * @param {string} area - One of `CHANGE_AREAS`
 * @returns {Promise<void>}
 */
const changed = ({ tx }, area) => tx.changed(area);

/**
 * Events with an id above `after`, oldest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ after?: number, limit?: number, types?: string[],
 * subjectKind?: string, subjectId?: string }} [query] - The cursor and
 * filters; a type ending in `.` or `.*` is a prefix
 * @returns {Promise<VespiaryEvent[]>} The events
 */
const list = async ({ store }, query = {}) => {
  const { where, params } = whereClause([
    ['id > ?', query.after ?? 0],
    query.subjectKind && ['subject_kind = ?', query.subjectKind],
    query.subjectId && ['subject_id = ?', query.subjectId],
    typeCondition(query.types),
  ]);
  const rows = await store.all(
    `SELECT * FROM events ${where} ORDER BY id ASC LIMIT ?`,
    [...params, clampLimit(query.limit, EVENT_LIST_LIMIT, MAX_EVENT_LIST_LIMIT)]
  );

  return rows.map(toEvent);
};

/**
 * The most recent events, newest first.
 *
 * @param {ReaderDeps} deps - The store and the event reader
 * @param {{ limit?: number, before?: number, types?: string[], alerts?: keyof typeof ALERT_VIEWS }} [query]
 * - A page cursor, exact types or prefixes, and alerts still open or already
 * over
 * @returns {Promise<VespiaryEvent[]>} The events
 */
const recent = async (deps, query = {}) => {
  const { store } = deps;
  const { where, params } = whereClause([
    query.alerts && [ALERT_VIEWS[query.alerts]],
    query.before && ['id < ?', query.before],
    typeCondition(query.types),
  ]);
  const rows = await store.all(
    `SELECT * FROM events ${where} ORDER BY id DESC LIMIT ?`,
    [...params, clampLimit(query.limit, RECENT_LIMIT, MAX_LIST_LIMIT)]
  );

  const events = rows.map(deps.read);
  if (
    !query.alerts &&
    (query.types?.length !== 1 || query.types[0] !== 'alert')
  ) {
    return events;
  }
  return withLifecycle(deps, rows, events);
};

/**
 * The newest event of a type, optionally about one subject.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} type - The event type
 * @param {{ subjectId?: string }} [filter] - The subject
 * @returns {Promise<VespiaryEvent | null>} The event, or null
 */
const latest = async ({ store }, type, filter = {}) => {
  const { where, params } = whereClause([
    ['type = ?', type],
    filter.subjectId && ['subject_id = ?', filter.subjectId],
  ]);
  const row = await store.get(
    `SELECT * FROM events ${where} ORDER BY id DESC LIMIT 1`,
    params
  );

  return row ? toEvent(row) : null;
};

/**
 * The orchestrator an event is about: events from before there were several
 * carry no id and were all `main`'s.
 *
 * @param {Pick<VespiaryEvent, 'data'>} event - An `orchestrator.*` event
 * @returns {string} The orchestrator's id
 */
export const orchestratorOf = event =>
  typeof event.data.orchestratorId === 'string'
    ? event.data.orchestratorId
    : MAIN_ORCHESTRATOR;

/**
 * The newest `orchestrator.state` event of each orchestrator. All of them
 * write the same type, so the newest row of the type can be any one's; the
 * data column is JSON in one dialect and JSONB in the other, so the match
 * happens here, over a bounded window of newest rows.
 *
 * @param {ReaderDeps} deps - The store and the event reader
 * @param {string[]} ids - The orchestrators
 * @returns {Promise<Map<string, VespiaryEvent>>} The events by orchestrator,
 * without those that wrote none
 */
const orchestratorStates = async ({ store, read }, ids) => {
  const wanted = new Set(ids);
  /** @type {Map<string, VespiaryEvent>} */
  const states = new Map();
  let before = Number.MAX_SAFE_INTEGER;

  for (
    let scanned = 0;
    scanned < ORCHESTRATOR_STATE_SCAN;
    scanned += ORCHESTRATOR_STATE_PAGE
  ) {
    const rows = await store.all(
      'SELECT * FROM events WHERE type = ? AND id < ? ORDER BY id DESC LIMIT ?',
      ['orchestrator.state', before, ORCHESTRATOR_STATE_PAGE]
    );
    for (const row of rows) {
      // Looking for one that never reported passes thousands of rows, which
      // would push the alerts out of the reader.
      const id = orchestratorOf({ data: fromJson(row.data, {}) });
      if (wanted.delete(id)) {
        states.set(id, read(row));
      }
      if (!wanted.size) {
        return states;
      }
    }

    if (rows.length < ORCHESTRATOR_STATE_PAGE) {
      return states;
    }

    before = Number(rows.at(-1)?.id);
  }

  return states;
};

/**
 * The newest `orchestrator.state` event of one orchestrator.
 *
 * @param {ReaderDeps} deps - The store and the event reader
 * @param {string} [id] - The orchestrator, `main` by default
 * @returns {Promise<VespiaryEvent | null>} The event, or null
 */
const orchestratorState = async (deps, id = MAIN_ORCHESTRATOR) => {
  const states = await orchestratorStates(deps, [id]);

  return states.get(id) ?? null;
};

/**
 * The id of the newest event.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<number>} The id, 0 when there is none
 */
const maxId = async ({ store }) => {
  const row = await store.get('SELECT MAX(id) AS id FROM events');

  return Number(row?.id ?? 0);
};

/**
 * Deletes events recorded before a time.
 *
 * @param {ServiceDeps} deps - The store
 * @param {number} olderThan - The cut-off, in ms since the epoch
 * @returns {Promise<number>} How many events were deleted
 */
const prune = async ({ store }, olderThan) =>
  deleteInSteps(store, 'events', ['at < ?', olderThan]);

/**
 * Event types whose latest row is read as current state (a chat channel's
 * status, an orchestrator's state, a host key alert): `trim` neither counts
 * nor deletes them, only their age prunes them.
 */
const STATE_EVENT_TYPES = Object.freeze([
  'alert',
  'messaging.notify',
  'messaging.status',
  'orchestrator.state',
]);

/**
 * Deletes the oldest events beyond the newest `maxRows`, leaving out those
 * that carry state.
 *
 * @param {ServiceDeps} deps - The store
 * @param {number} maxRows - How many events to keep at most
 * @returns {Promise<number>} How many events were deleted
 */
const trim = async ({ store }, maxRows) => {
  const kept = `type NOT IN ${sqlList(STATE_EVENT_TYPES)}`;

  return deleteInSteps(store, 'events', [
    `${kept} AND id < (SELECT id FROM events WHERE ${kept} ORDER BY id DESC LIMIT 1 OFFSET ?)`,
    ...STATE_EVENT_TYPES,
    ...STATE_EVENT_TYPES,
    Math.max(0, maxRows - 1),
  ]);
};

/**
 * Re-emits, flagged `remote`, the events other nodes wrote after `last`.
 *
 * @param {ServiceDeps} deps - The store, the bus and this node's id
 * @param {number} last - The newest id already seen
 * @returns {Promise<number>} The newest id seen now
 */
const emitRemoteEvents = async ({ store, events, nodeId }, last) => {
  const rows = await store.all(
    `SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT ${EVENT_TAIL_BATCH}`,
    [last]
  );
  let newest = last;

  for (const row of rows) {
    const event = toEvent(row);

    newest = Math.max(newest, event.id);

    if (event.nodeId !== nodeId) {
      events.emit(event.type, { ...event, remote: true });
    }
  }

  return newest;
};

/**
 * Notes where the table ends now, for a tail that starts later: what other
 * nodes write in between is told then.
 *
 * @param {ServiceDeps & { tail: { after: number } }} deps - The store and the
 * note
 * @returns {Promise<void>}
 */
const followFromHere = async deps => {
  deps.tail.after = await maxId(deps);
};

/**
 * Cluster members share one events table: poll it for rows written by other
 * nodes and re-emit them on the local bus (flagged `remote`), so SSE clients
 * and modules here see the whole cluster. Change signals have no row there,
 * so their marks are read too. Without `followFromHere` the first poll only
 * finds where the table ends; a poll still running when the next is due skips
 * it.
 *
 * @param {ServiceDeps & { tail: { after: number } }} deps - The store, the bus,
 * this node's id and logger
 * @param {{ intervalMs?: number }} [options] - The poll interval
 * @returns {() => Promise<void>} Stops the tail, once its poll ended
 */
const startRemoteTail = (deps, options = {}) => {
  let last = deps.tail.after;
  /** @type {Map<string, string> | null} */
  let marks = null;

  /**
   * Finds where the table ends on the first poll, then re-emits what other
   * nodes wrote since.
   *
   * @returns {Promise<void>}
   */
  const poll = async () => {
    if (last < 0) {
      last = await maxId(deps);
    } else {
      last = await emitRemoteEvents(deps, last);
    }

    marks = await emitRemoteChanges(deps, marks);
  };

  /**
   * Logs a failed poll; the next one tries again.
   *
   * @param {unknown} error - What the poll threw
   * @returns {void}
   */
  const onError = error => deps.log.warn({ err: error }, 'event tail failed');

  /**
   * Runs the first poll right away instead of one interval later.
   *
   * @returns {Promise<void>}
   */
  const pollNow = async () => {
    try {
      await poll();
    } catch (error) {
      onError(error);
    }
  };

  const first = pollNow();
  const timer = every(
    options.intervalMs ?? EVENT_TAIL_INTERVAL_MS,
    async () => {
      // Next to a slow first read, another would set a newer baseline, and
      // what other nodes wrote between the two would be lost.
      await first;
      await poll();
    },
    onError
  );

  return () => stopTimers([timer]);
};

/**
 * The persistent event log behind the bus: paging, pruning, the cluster tail
 * and the alerts kept in it.
 *
 * @param {ServiceDeps} deps - The store, transactor, bus, node id and logger
 * @returns {BoundOperations<{ append: typeof append, changed: typeof changed,
 * list: typeof list, recent: typeof recent, latest: typeof latest,
 * orchestratorState: typeof orchestratorState, orchestratorStates: typeof
 * orchestratorStates, maxId: typeof maxId, prune:
 * typeof prune, trim: typeof trim, followFromHere: typeof followFromHere,
 * startRemoteTail: typeof startRemoteTail,
 * sweepAlerts: typeof sweepAlerts, endAlerts: typeof endAlerts, hasFreshAlert:
 * typeof hasFreshAlert, hasOpenAlert: typeof hasOpenAlert, dismissAlerts: typeof dismissAlerts }>} The bound event log
 * operations
 */
export const createEventsLogService = deps =>
  bindOperations(
    { ...deps, read: createEventReader(), tail: { after: -1 } },
    {
      append,
      changed,
      list,
      recent,
      latest,
      orchestratorState,
      orchestratorStates,
      maxId,
      prune,
      trim,
      followFromHere,
      startRemoteTail,
      sweepAlerts,
      endAlerts,
      hasFreshAlert,
      hasOpenAlert,
      dismissAlerts,
    }
  );
