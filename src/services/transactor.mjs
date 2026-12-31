import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

import { bindOperations } from '#core/operations.mjs';
import { deliveryData } from '#services/logs/redaction.mjs';
import { toJson } from '#store/columns.mjs';
import { CommitUnknown } from '#store/errors.mjs';

import { isNotice, structuredAlert } from './alerts.mjs';
import { CHANGE_AREAS, emitChange, markChange } from './changes.mjs';
import { COMMIT_RETRY_MS, PG_EVENTS_LOCK } from './constants.mjs';
import { levelOf } from './log-levels.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { TxOptions } from '#store/types.d.ts' */
/** @import { Subject, Transactor, TransactorDeps } from './types.d.ts' */

/**
 * @typedef {object} PendingCommit
 * @property {boolean} serializable Whether it is a SERIALIZABLE one
 * @property {(() => Promise<unknown>)[]} last Statements to run before those events
 * @property {VespiaryEvent[]} events Events to write and emit on commit
 * @property {(() => void)[]} commits Callbacks to run on commit
 * @property {Set<string>} areas Areas to signal as changed on commit
 */

/**
 * @typedef {TransactorDeps & { pending: AsyncLocalStorage<PendingCommit> }}
 * TransactorState
 */

const INSERT_EVENT = {
  sqlite:
    'INSERT INTO events (at, type, node_id, subject_kind, subject_id, data, level, alert_closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
  postgres:
    'WITH ordered AS (SELECT pg_advisory_xact_lock(?)) INSERT INTO events (at, type, node_id, subject_kind, subject_id, ' +
    'data, level, alert_closed_at) SELECT ?::bigint, ?, ?, ?, ?, ?::jsonb, ?::smallint, ?::bigint FROM ordered RETURNING id',
};

/**
 * Whether an alert has nothing to follow up. A recovery stays open until the
 * next pass has closed what it ends.
 *
 * @param {VespiaryEvent} event - The event
 * @returns {boolean} True for a notice
 */
const closedFromStart = ({ type, data }) =>
  type === 'alert' && isNotice(data) && !data.resolves;

/**
 * Writes an event row and stores the id it got on the event.
 *
 * @param {TransactorDeps} deps - The store and this node's id
 * @param {VespiaryEvent} event - The event, without its id yet
 * @returns {Promise<void>}
 */
const insertEvent = async ({ store, nodeId }, event) => {
  const values = [
    event.at,
    event.type,
    nodeId,
    event.subjectKind,
    event.subjectId,
    toJson(event.data),
    event.level ?? levelOf(event.type, event.data),
    closedFromStart(event) ? event.at : null,
  ];
  const [sql, params] =
    store.driver === 'postgres'
      ? [INSERT_EVENT.postgres, [PG_EVENTS_LOCK, ...values]]
      : [INSERT_EVENT.sqlite, values];
  const row = await store.get(sql, params);

  event.id = Number(row?.id);
};

/**
 * Tells this process what a transaction did, now that it is saved.
 *
 * @param {TransactorState} state - The bus and this node's id
 * @param {PendingCommit} pending - What the transaction left to do
 * @returns {void}
 */
const announce = (state, { commits, events, areas }) => {
  for (const commit of commits) {
    commit();
  }

  for (const event of events) {
    state.events.emit(event.type, event);
  }

  for (const area of areas) {
    emitChange(state, { area, nodeId: state.nodeId });
  }
};

/**
 * Tells this process what a transaction did whose COMMIT got no answer, if it
 * was saved: its event is there once the database answers, or never will be.
 * Of one without an event nobody can know.
 *
 * @param {TransactorState} state - The store, the bus and this node's id
 * @param {PendingCommit} pending - What the transaction left to do
 * @returns {Promise<void>}
 */
const announceIfSaved = async (state, pending) => {
  const [first] = pending.events;

  if (!first) {
    return;
  }

  for (;;) {
    try {
      const saved = await state.store.tx(async db => {
        // The transaction has this lock until it ended one way or the other.
        await db.get('SELECT pg_advisory_xact_lock(?)', [PG_EVENTS_LOCK]);
        // A server that took over can give the same id to another event.
        const event = await db.get(
          'SELECT id FROM events WHERE id = ? AND node_id = ? AND type = ? AND at = ?',
          [first.id, state.nodeId, first.type, first.at]
        );

        return event;
      });

      if (saved) {
        announce(state, pending);
      }

      return;
    } catch (error) {
      // Only a store that was closed fails without a code.
      if (!(/** @type {{ code?: string }} */ (error).code)) {
        return;
      }
    }

    await sleep(COMMIT_RETRY_MS, undefined, { ref: false });
  }
};

/**
 * Runs `fn` in one store transaction; the events it appends are written
 * last, then emitted once the transaction committed. Inside an open
 * transaction `fn` just joins it.
 *
 * @template T
 * @param {TransactorState} state - The store, the bus and the pending events
 * @param {() => Promise<T>} fn - The transaction body
 * @param {TxOptions} [options] - Isolation and retry budget
 * @returns {Promise<T>} What `fn` returned
 */
const run = async (state, fn, options) => {
  if (state.pending.getStore()) {
    return fn();
  }

  const serializable = Boolean(options?.serializable);
  /** @returns {PendingCommit} Nothing to do yet */
  const nothing = () => ({
    serializable,
    last: [],
    events: [],
    commits: [],
    areas: new Set(),
  });
  let pending = nothing();
  /**
   * The whole transaction, from its start again on a retry.
   *
   * @returns {Promise<T>} What `fn` returned
   */
  const body = async () => {
    pending = nothing();
    const value = await state.pending.run(pending, fn);

    for (const statement of pending.last) {
      await statement();
    }

    if (state.store.driver === 'postgres') {
      // In one order, so two transactions never wait for each other.
      for (const area of CHANGE_AREAS.filter(name => pending.areas.has(name))) {
        await markChange(state, area);
      }
    }

    // The last statements before COMMIT, so the events lock is held only for
    // the commit itself.
    for (const event of pending.events) {
      await insertEvent(state, event);
    }

    return value;
  };

  try {
    const result = await state.store.tx(body, options);
    announce(state, pending);

    return result;
  } catch (error) {
    if (error instanceof CommitUnknown) {
      void announceIfSaved(state, pending);
    }

    throw error;
  }
};

/**
 * Records an event: inside `run` it is written with the transaction and
 * emitted after commit, otherwise written and emitted at once.
 *
 * @param {TransactorState} state - The store, the bus and the pending events
 * @param {string} type - The event type
 * @param {Subject | null} subject - What the event is about
 * @param {Record<string, unknown>} [data] - The event's payload
 * @returns {Promise<VespiaryEvent>} The event; inside `run` it has its id only
 * once `run` resolves
 */
const append = async (state, type, subject, data = {}) => {
  /** @type {VespiaryEvent} */
  const event = {
    id: 0,
    at: state.clock.now(),
    type,
    nodeId: state.nodeId,
    subjectKind: subject?.kind ?? null,
    subjectId: subject?.id ?? null,
    data:
      type === 'messaging.notify'
        ? { id: data.id, kind: data.kind, count: data.count }
        : deliveryData(
            type,
            type === 'alert' ? structuredAlert(subject, data) : data
          ),
    level: levelOf(type, data),
  };
  const pending = state.pending.getStore();

  if (pending) {
    pending.events.push(event);

    return event;
  }

  await insertEvent(state, event);
  state.events.emit(type, event);

  return event;
};

/**
 * Runs a statement that takes a lock everybody needs, such as the one for the
 * order of the audit log, just before the surrounding transaction commits: held
 * earlier, it would be in no one order with the locks taken after it. Runs it
 * at once outside a transaction, and in a SERIALIZABLE one: there it fails when
 * another commit changed the row since the transaction began, which a long one
 * would meet at every attempt if it took the row last.
 *
 * @param {TransactorState} state - The pending statements
 * @param {() => Promise<unknown>} statement - Runs it
 * @returns {Promise<void>}
 */
const last = async (state, statement) => {
  const pending = state.pending.getStore();

  if (pending && !pending.serializable) {
    pending.last.push(statement);
  } else {
    await statement();
  }
};

/**
 * Runs `fn` after the surrounding transaction commits and before its events
 * go out (at once outside a transaction), so in-memory state such as caches
 * is current for every listener.
 *
 * @param {TransactorState} state - The pending commit callbacks
 * @param {() => void} fn - The callback
 * @returns {void}
 */
const onCommit = (state, fn) => {
  const pending = state.pending.getStore();

  if (pending) {
    pending.commits.push(fn);
  } else {
    fn();
  }
};

/**
 * Signals that something in an area changed, once the surrounding transaction
 * commits (at once outside a transaction).
 *
 * @param {TransactorState} state - The store, the bus and the pending areas
 * @param {string} area - One of `CHANGE_AREAS`
 * @returns {Promise<void>}
 */
const changed = (state, area) =>
  run(state, async () => {
    /** @type {PendingCommit} */ (state.pending.getStore()).areas.add(area);
  });

/**
 * Creates the transactor services write through: it ties event rows to the
 * transaction that caused them and emits them only after commit.
 *
 * @param {TransactorDeps} deps - The store, the bus, this node's id and the
 * clock
 * @returns {Transactor} The transactor
 */
export const createTransactor = deps =>
  /** @type {Transactor} */ (
    bindOperations(
      { ...deps, pending: new AsyncLocalStorage() },
      { run, append, last, onCommit, changed }
    )
  );
