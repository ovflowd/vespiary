import { AsyncLocalStorage } from "node:async_hooks";

import { z } from "zod";

import { VespiaryError } from "../core/errors.js";

/** @import { Store, TxOptions } from '../store/types.js' */
/** @import { EventBus, VespiaryEvent } from '../core/events.js' */

/**
 * @typedef {object} ServiceDeps
 * @property {Store} store
 * @property {EventBus} events
 * @property {import('pino').Logger} log
 * @property {import('../core/clock.js').Clock} clock
 * @property {import('../core/secrets.js').Secrets} secrets
 * @property {string} nodeId
 * @property {Transactor} tx
 */

/**
 * @typedef {object} Subject
 * @property {string} kind
 * @property {string} id
 */

/**
 * @typedef {object} Transactor
 * @property {<T>(fn: () => Promise<T>, options?: TxOptions) => Promise<T>} run
 *   runs `fn` in one store transaction; events appended inside are emitted on the bus only after commit
 * @property {(type: string, subject: Subject | null, data?: Record<string, unknown>) => Promise<VespiaryEvent>} append
 *   inside `run` the row is written just before COMMIT, so the returned event has its id only after `run` resolves
 * @property {(fn: () => void) => void} onCommit
 *   runs `fn` after the surrounding transaction commits and before its events go out (at once outside a transaction),
 *   so in-memory state such as caches is current for every listener
 */

// An escaped NUL (`\u0000`, not preceded by an escaping backslash): postgres JSONB rejects it (22P05).
const JSON_NUL = /(?<!\\)((?:\\\\)*)\\u0000/g;

/** @param {unknown} value */
export const toJson = (value) => JSON.stringify(value ?? null).replace(JSON_NUL, "$1");

/**
 * @template T
 * @param {unknown} value
 * @param {T} fallback
 * @returns {any}
 */
export function fromJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * Appended to a SELECT whose row the transaction rewrites from what it read, so a concurrent writer waits instead of
 * being overwritten (SQLite already runs one transaction at a time).
 * @param {Store} store
 */
export const forUpdate = (store) => (store.driver === "postgres" ? " FOR UPDATE" : "");

/** @param {unknown} value */
export const toFlag = (value) => (value ? 1 : 0);
/** @param {unknown} value */
export const fromFlag = (value) => value === 1 || value === true || value === "1";
/** @param {unknown} value  a nullable numeric column (postgres BIGINT arrives as a string) */
export const num = (value) => (value === null || value === undefined ? null : Number(value));
/** @param {unknown} value */
export const toBuffer = (value) => (Buffer.isBuffer(value) ? value : Buffer.from(/** @type {Uint8Array} */ (value)));

// Arbitrary constant, shared by every schema in the database. Holding it from an event's INSERT until COMMIT makes
// postgres hand out event ids in commit order, so a reader paging with `id > cursor` never passes a row that commits
// later with a lower id.
const PG_EVENTS_LOCK = 770_002;

const INSERT_EVENT = {
  sqlite:
    "INSERT INTO events (at, type, node_id, subject_kind, subject_id, data) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
  postgres:
    "WITH ordered AS (SELECT pg_advisory_xact_lock(?)) INSERT INTO events (at, type, node_id, subject_kind, subject_id, " +
    "data) SELECT ?::bigint, ?, ?, ?, ?, ?::jsonb FROM ordered RETURNING id",
};

/**
 * @param {{ store: Store, events: EventBus, nodeId: string, clock: { now: () => number } }} deps
 * @returns {Transactor}
 */
export function createTransactor({ store, events, nodeId, clock }) {
  /** @type {AsyncLocalStorage<{ events: VespiaryEvent[], commits: (() => void)[] }>} */
  const pending = new AsyncLocalStorage();

  /**
   * @param {string} type
   * @param {Subject | null} subject
   * @param {Record<string, unknown>} data
   * @returns {VespiaryEvent}
   */
  const draft = (type, subject, data) => ({
    id: 0,
    at: clock.now(),
    type,
    nodeId,
    subjectKind: subject?.kind ?? null,
    subjectId: subject?.id ?? null,
    data,
  });

  /** @param {VespiaryEvent} event */
  const insert = async (event) => {
    const values = [event.at, event.type, nodeId, event.subjectKind, event.subjectId, toJson(event.data)];
    const [sql, params] =
      store.driver === "postgres"
        ? [INSERT_EVENT.postgres, [PG_EVENTS_LOCK, ...values]]
        : [INSERT_EVENT.sqlite, values];
    const row = await store.get(sql, params);
    event.id = Number(row?.id);
  };

  return {
    async run(fn, options) {
      if (pending.getStore()) return fn();
      let buffer = { events: /** @type {VespiaryEvent[]} */ ([]), commits: /** @type {(() => void)[]} */ ([]) };
      const result = await store.tx(async () => {
        buffer = { events: [], commits: [] };
        const value = await pending.run(buffer, fn);
        // Last statements before COMMIT, so the events lock is held only for the commit itself.
        for (const event of buffer.events) await insert(event);
        return value;
      }, options);
      for (const commit of buffer.commits) commit();
      for (const event of buffer.events) events.emit(event.type, event);
      return result;
    },
    async append(type, subject, data = {}) {
      const event = draft(type, subject, data);
      const buffer = pending.getStore();
      if (buffer) {
        buffer.events.push(event);
        return event;
      }
      await insert(event);
      events.emit(type, event);
      return event;
    },
    onCommit(fn) {
      const buffer = pending.getStore();
      if (buffer) buffer.commits.push(fn);
      else fn();
    },
  };
}

/** Job and request priority: higher goes first. */
export const prioritySchema = z.number().int().min(-1000).max(1000);

/**
 * Parses with zod and throws `E_INVALID` with the issues as details.
 * @template {z.ZodType} S
 * @param {S} schema
 * @param {unknown} value
 * @param {string} [what]
 * @returns {z.output<S>}
 */
export function parseInput(schema, value, what = "input") {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new VespiaryError("E_INVALID", `invalid ${what}: ${z.prettifyError(result.error)}`, {
      details: result.error.issues.map((issue) => ({
        path: issue.path.map(String),
        message: issue.message,
        code: issue.code,
      })),
    });
  }
  return result.data;
}

/**
 * @param {number | undefined} limit
 * @param {number} [fallback]
 * @param {number} [max]
 */
export function clampLimit(limit, fallback = 100, max = 1000) {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(limit)));
}
