import type { Logger } from 'pino';

import type { STORE_DRIVERS } from './constants.mjs';

export type StoreDriver = (typeof STORE_DRIVERS)[number];

export type SqlValue = string | number | bigint | null | Uint8Array;

export type Row = Record<string, any>;

export interface RunResult {
  changes: number;
}

export interface Queryable {
  all(sql: string, params?: SqlValue[]): Promise<Row[]>;
  get(sql: string, params?: SqlValue[]): Promise<Row | undefined>;
  run(sql: string, params?: SqlValue[]): Promise<RunResult>;
  /** Runs a multi-statement script, without parameters. */
  exec(sql: string): Promise<void>;
}

export interface TxOptions {
  /** Postgres: SERIALIZABLE isolation, retried on 40001 (lease and leader operations). */
  serializable?: boolean;
  /** Postgres: the retry budget for serialization failures (default 10). */
  retries?: number;
}

export interface Store extends Queryable {
  driver: StoreDriver;
  tx<T>(fn: (db: Queryable) => Promise<T>, options?: TxOptions): Promise<T>;
  inTx(): boolean;
  close(): Promise<void>;
}

/** Runs `fn` against the queryable a statement should go to. */
export type QueryRouter = <T>(fn: (db: Queryable) => Promise<T>) => Promise<T>;

export interface OpenStoreOptions {
  driver: StoreDriver;
  /** Postgres: the connection URL. SQLite: a file path or `:memory:`, used when `path` is absent. */
  url?: string | null;
  /** SQLite: the database file path. */
  path?: string;
  /** Postgres: the schema to put first on the search path. */
  schema?: string;
  log?: Logger;
}

export interface PostgresStoreOptions {
  url: string;
  schema?: string;
  /** The pool size. */
  max?: number;
  log?: Logger;
}

export interface Migration {
  id: string;
  sqlite: string;
  postgres: string;
}

export interface MigrateOptions {
  migrations?: Migration[];
}
