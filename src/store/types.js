/**
 * @typedef {string | number | bigint | null | Uint8Array} SqlValue
 * @typedef {Record<string, any>} Row
 * @typedef {{ changes: number }} RunResult
 *
 * @typedef {object} Queryable
 * @property {(sql: string, params?: SqlValue[]) => Promise<Row[]>} all
 * @property {(sql: string, params?: SqlValue[]) => Promise<Row | undefined>} get
 * @property {(sql: string, params?: SqlValue[]) => Promise<RunResult>} run
 * @property {(sql: string) => Promise<void>} exec    multi-statement script, no params
 *
 * @typedef {object} TxOptions
 * @property {boolean} [serializable]  postgres: SERIALIZABLE isolation, retried on 40001 (lease/leader ops)
 * @property {number} [retries]        postgres: retry budget for serialization failures (default 10)
 *
 * @typedef {Queryable & {
 *   driver: 'sqlite' | 'postgres',
 *   tx: <T>(fn: (db: Queryable) => Promise<T>, options?: TxOptions) => Promise<T>,
 *   inTx: () => boolean,
 *   close: () => Promise<void>,
 * }} Store
 */

export const STORE_DRIVERS = /** @type {const} */ (["sqlite", "postgres"]);
