import type {
  ClientBase,
  PoolClient,
  PoolConfig,
  QueryConfig,
  QueryResult,
} from 'pg';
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
  /** Postgres: no time limits, for a migration. */
  unlimited?: boolean;
}

/** What is wrong with this process's hold on a SQLite store's files, by file name. */
export interface StoreFileHealth {
  /** Files it has open that were deleted: what it writes there is lost. */
  deleted: string[];
  /** The database or -shm open without SQLite's lock: other programs think it is not in use. */
  unlocked: string[];
}

export interface Store extends Queryable {
  driver: StoreDriver;
  tx<T>(fn: (db: Queryable) => Promise<T>, options?: TxOptions): Promise<T>;
  inTx(): boolean;
  /** SQLite: copies the database into `file` (new or empty) through this connection. Postgres refuses. */
  backup(file: string): Promise<void>;
  /** SQLite on Linux: the files this process holds unlocked or deleted. Null elsewhere. */
  inspectFiles(): Promise<StoreFileHealth | null>;
  /** Postgres: for a daemon that stops. Whatever still waits after `ms`, or is asked later, fails. SQLite: nothing. */
  hurry(ms: number): void;
  close(): Promise<void>;
}

/** Runs `fn` against the queryable a statement should go to. */
export type QueryRouter = <T>(fn: (db: Queryable) => Promise<T>) => Promise<T>;

/** A SQLite `synchronous` level (`SQLITE_SYNCHRONOUS`). */
export type SqliteSynchronous = 'FULL' | 'NORMAL';

export interface OpenStoreOptions {
  driver: StoreDriver;
  /** Postgres: the connection URL. SQLite: a file path or `:memory:`, used when `path` is absent. */
  url?: string | null;
  /** SQLite: the database file path. */
  path?: string;
  /** SQLite: `PRAGMA synchronous`, FULL by default. */
  synchronous?: SqliteSynchronous;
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
  limits?: PostgresLimits;
}

/** Time limits in ms, each by default the constant of the same name in constants.mjs. */
export interface PostgresLimits {
  connectMs?: number;
  poolWaitMs?: number;
  lockMs?: number;
  idleTxMs?: number;
  statementMs?: number;
  answerMs?: number;
}

export interface PostgresPoolOptions extends Omit<PoolConfig, 'log'> {
  log?: Logger;
  limits?: PostgresLimits;
}

export interface PostgresPool {
  /** Takes a connection, to be released. */
  connect(): Promise<PoolClient>;
  /** Sends one request, without a limit for its answer in an unlimited transaction. */
  send(
    client: ClientBase,
    request: QueryConfig,
    options?: Pick<TxOptions, 'unlimited'>
  ): Promise<QueryResult>;
  hurry: Store['hurry'];
  close: Store['close'];
}

export interface Migration {
  /** Earlier id of the same migration on a development branch. */
  previousId?: string;
  developmentId?: string;
  /** A migration of a development branch whose recorded time this one keeps. */
  replaces?: string;
  id: string;
  sqlite: string;
  postgres: string;
  /** Moves data the DDL cannot, in the migration's transaction, after it. */
  backfill?: (db: Queryable, context: MigrationContext) => Promise<void>;
  /**
   * Runs the backfill again at every start once the migration is applied,
   * for rows that cluster members still on an older version write after it.
   * The backfill must be safe to repeat, on the schema of later migrations
   * too.
   */
  repeatBackfill?: boolean;
}

export interface MigrationContext {
  driver: StoreDriver;
  /** The time the migration runs at. */
  now: number;
}

export interface MigrateOptions {
  migrations?: Migration[];
}
