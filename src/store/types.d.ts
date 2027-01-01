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
  /** No time limits, for a migration. */
  unlimited?: boolean;
  /** SQLite: how long it may take before it is undone (default 60 s). */
  limitMs?: number;
  /** Postgres: every statement sees the database as it was at the first. */
  snapshot?: boolean;
}

/** One table as a copy of the store carries it. */
export interface CopyTable {
  name: string;
  columns: string[];
  /** Columns that hold JSON text. */
  json: string[];
  /** Columns that must not be cleaned on the way, or all of them. */
  strict: string[] | true;
  /** The column that numbers new rows. */
  serial?: string;
  /** A reference of the table to itself. */
  later?: string;
}

export interface CopyContext {
  from: StoreDriver;
  to: StoreDriver;
  /** The rows and columns whose text lost a NUL or half a character. */
  cleaned: Set<string>;
}

export interface CopyOptions {
  /** Postgres: throw away what the target holds. */
  replace?: boolean;
  /** Keep nothing: do all of it, then roll back. */
  rehearse?: boolean;
  /** Runs in the target's transaction once all is copied and compared. */
  finish?: (target: Store) => Promise<void>;
}

export interface CopyReport {
  /** Rows by table. */
  rows: Record<string, number>;
  cleaned: string[];
  /** Tables of the source that are not Vespiary's. */
  left: string[];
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
  /** Copies the database into `file`, a new or empty one, as a SQLite database. */
  backup(file: string): Promise<void>;
  /** SQLite on Linux: the files this process holds unlocked or deleted. Null elsewhere. */
  inspectFiles(): Promise<StoreFileHealth | null>;
  /** Postgres: for a daemon that stops. Whatever still waits after `ms`, or is asked later, fails. SQLite: nothing. */
  hurry(ms: number): void;
  /** SQLite: for whoever is about to end the process. The exit does not wait for a thread that still has a statement. */
  abandon?(): void;
  /** What the read cache holds and did, null without one. */
  cacheStats(): CacheStats | null;
  close(): Promise<void>;
}

/** A call of a `Queryable`. */
export interface Statement {
  kind: 'all' | 'get' | 'run' | 'exec';
  sql: string;
  params?: SqlValue[];
}

/** Runs `fn` against the queryable a statement should go to. */
export type QueryRouter = <T>(
  fn: (db: Queryable) => Promise<T>,
  statement: Statement
) => Promise<T>;

/** What the read cache needs to know about a statement. */
export interface StatementFacts {
  /** The words that may name a table, in lower case. */
  words: string[];
  /** Whether its answer may be kept, if its tables allow. */
  cacheable: boolean;
  /** Whether it is a write whose words tell what it changes. */
  write: boolean;
  /** Whether it may change the schema. */
  schema: boolean;
}

/** The tables of a database, and what a change of one changes besides. */
export interface StoreCatalog {
  tables: Set<string>;
  also: Map<string, Set<string>>;
  /** Views, and tables whose triggers run what they do not name. */
  opaque: Set<string>;
}

/** When a read began. */
export interface CacheMark {
  epoch: number;
  sequence: number;
  at: number;
}

export interface CachedRead {
  result: any;
  bytes: number;
  since: CacheMark;
  tables: string[];
}

export interface ReadCacheOptions {
  driver: StoreDriver;
  /** Reads past the cache. */
  catalog: () => Queryable;
  /**
   * Notices what other processes changed, and clears the cache for it. True
   * when what is kept counts, false when it does not, undefined when it could
   * not look just now. `wait` for tests: else a busy store does not look.
   */
  confirm: (wait: boolean) => Promise<boolean | undefined>;
  /** How long an entry may live, no limit by default. */
  ttlMs?: number;
  /** For tests: the file differences from the database go to. */
  verify?: string;
}

/** The writes of one transaction, which count when it commits. */
export interface CacheTransaction {
  note(statement: Statement): void;
  /** Called as the COMMIT is sent; what it returns, once it answered. */
  committing(): () => void;
  undone(): void;
}

export interface CacheStats {
  hits: number;
  misses: number;
  /** Reads of a page that are never kept. */
  skipped: number;
  /** Reads that went to the database as others' changes could not be told. */
  unconfirmed: number;
  entries: number;
  bytes: number;
  /** Why it is off at the moment, if it is. */
  off?: string | null;
}

export interface PostgresCacheOptions {
  /** Reads past the cache. */
  db: Queryable;
  /** Sends a named statement past the cache. */
  ask: (request: QueryConfig) => Promise<QueryResult>;
  /** The server processes of the store's own connections. */
  processes: () => number[];
  /** The name the connections carry, for tests. */
  name: string;
  /** For tests: the file differences from the database go to. */
  verify?: string;
}

/** What the parts of a read cache share. */
export interface CacheParts {
  statements: (sql: string) => StatementFacts;
  marks: {
    mark(): CacheMark;
    unchanged(since: CacheMark, tables: readonly string[]): boolean;
    begin(tables: readonly string[] | null): () => void;
    all(): void;
  };
  shelf: {
    get(key: string): CachedRead | undefined;
    set(key: string, entry: CachedRead): void;
    drop(key: string): void;
    clear(): void;
    size(): { entries: number; bytes: number };
  };
  schema: {
    known(): StoreCatalog | null;
    learn(): Promise<StoreCatalog | null>;
    forget(): void;
  };
}

export interface ReadCache {
  read<T>(statement: Statement, load: () => Promise<T>): Promise<T>;
  written<T>(statement: Statement, send: () => Promise<T>): Promise<T>;
  transaction(): CacheTransaction;
  clear(): void;
  hold(ms: number): void;
  stats(): CacheStats;
}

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
  /** SQLite: threads that answer the reads of pages (default none, else two or more). */
  readers?: number;
  /**
   * SQLite: told when one of the store's threads ended or is stuck, so nothing
   * works any more. The process then has to end.
   */
  onFailure?: (error: Error) => void;
  /** Whether reads for pages may be kept in memory, false by default. */
  cache?: boolean;
  /**
   * Postgres: tell a daemon on the same database that this process writes, so
   * it drops what it kept.
   */
  announce?: boolean;
  log?: Logger;
}

export type SqliteStoreOptions = { path: string; verify?: string } & Pick<
  OpenStoreOptions,
  'synchronous' | 'readers' | 'onFailure' | 'cache'
>;

/** What a thread with a connection to a SQLite store is started with. */
export interface SqliteThreadOptions {
  path: string;
  readOnly: boolean;
  /** The writer's `synchronous` level, FULL by default. */
  synchronous?: SqliteSynchronous;
}

export interface SqliteQuestion {
  id: number;
  op: 'all' | 'get' | 'run' | 'exec' | 'rollback' | 'copy' | 'close';
  /** The statement or script; for `copy` the file. */
  sql?: string;
  params?: SqlValue[];
  /** Refused unless a transaction is open. */
  inTransaction?: boolean;
}

/** A question as it is asked: its number follows. */
export type SqliteAsk = Omit<SqliteQuestion, 'id'> & {
  /** May take as long as it takes, so a thread at it never counts as stuck. */
  long?: boolean;
};

/** An error as it crosses between threads. */
export interface SqliteFailure {
  message: string;
  code?: string;
  /** SQLite's extended result code, and its words. */
  errcode?: number;
  errstr?: string;
}

export interface SqliteAnswer {
  id: number;
  value?: any;
  cpuMs?: number;
  failure?: SqliteFailure;
}

export interface SqliteThread {
  ask(question: SqliteAsk): Promise<SqliteAnswer>;
  /** How many questions wait for an answer. */
  waiting(): number;
  /** How many looks before this one found it at the same question, 0 for none. */
  look(): number;
  /** Whether it may still be at a question, also after it was given up. */
  owes(): boolean;
  close(): Promise<void>;
  /** Gives it up at once, whatever it still owes, without waiting for it. */
  stop(why: Error): void;
}

/** The threads that answer the reads of pages, and the one that makes backups. */
export interface SqliteReaders {
  queries: Queryable;
  copy(file: string): Promise<void>;
  /** The most looks that found one of them at the same question. */
  look(): number;
  /** Whether one of them may still be at a question. */
  owes(): boolean;
  close(): Promise<void>;
  /** Gives them up at once, whatever they still owe. */
  stop(why: Error): void;
}

export interface PostgresStoreOptions {
  url: string;
  schema?: string;
  cache?: boolean;
  announce?: boolean;
  verify?: string;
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
  /** The server processes of this pool's connections, also just closed ones. */
  processes(): number[];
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
  log?: import('pino').Logger;
}

/** The clear header of an encrypted backup. */
export interface BackupHeader {
  format: 1;
  keyId: string;
  salt: string;
  at: number;
  version: string;
}

export interface BackupKey {
  key: Buffer;
  id: string;
  createdAt: number;
  /** When a person was first shown it, to save it. */
  shownAt: number | null;
}

export interface BackupEntry {
  id: string;
  at: number;
  size: number;
  keyId: string;
  version: string;
}
