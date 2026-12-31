export const STORE_DRIVERS = /** @type {const} */ (['sqlite', 'postgres']);

/**
 * The `synchronous` levels a SQLite store may use. FULL fsyncs the WAL on every
 * commit; NORMAL only at checkpoints, which in WAL mode can lose the last
 * commits to a power cut or OS crash but never corrupts the database.
 */
export const SQLITE_SYNCHRONOUS = /** @type {const} */ (['FULL', 'NORMAL']);

/**
 * Prepared statements a SQLite store keeps, least recently used evicted first.
 */
export const STATEMENT_CACHE_SIZE = 200;

/** How long SQLite waits on a lock held by another connection. */
export const SQLITE_BUSY_TIMEOUT_MS = 5000;

/**
 * How long statements may follow one another before the store lets timers and
 * requests in.
 */
export const LONGEST_TURN_MS = 25;

/** The mode of the database and its -wal and -shm: the daemon's alone. */
export const SQLITE_FILE_MODE = 0o600;

/** This process's open descriptors, as links to what each one holds. */
export const PROC_FD_DIR = '/proc/self/fd';

/**
 * This process's descriptors, each with the file locks taken through it.
 */
export const PROC_FDINFO_DIR = '/proc/self/fdinfo';

/**
 * A granted POSIX lock in a descriptor's fdinfo, as in
 * `lock:\t1: POSIX  ADVISORY  READ <pid> <major>:<minor>:<inode> 128 128`.
 */
export const POSIX_LOCK_LINE = /^lock:\s+\d+:\s+POSIX\s/m;

/** How Linux ends the link of a descriptor whose file was deleted. */
export const DELETED_LINK_SUFFIX = ' (deleted)';

export const SQLITE_CONSTRAINT_UNIQUE = 2067;
export const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;

/** Reads the database server's current time in epoch ms, per driver. */
export const STORE_TIME_SQL = {
  sqlite:
    "SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS now",
  postgres:
    'SELECT (extract(epoch from clock_timestamp()) * 1000)::bigint AS now',
};

export const PG_INT8_OID = 20;
export const PG_NUMERIC_OID = 1700;
export const PG_UNIQUE_VIOLATION = '23505';
export const PG_SERIALIZATION_FAILURES = new Set(['40001', '40P01']);

/** Connections a postgres store pools by default. */
export const PG_POOL_SIZE = 10;

/** Serialization failures a SERIALIZABLE transaction retries by default. */
export const PG_TX_RETRIES = 10;

/**
 * The first retry waits about this long; each later one doubles it, up to the
 * cap.
 */
export const PG_RETRY_BASE_MS = 10;
export const PG_RETRY_MAX_MS = 500;

/**
 * Arbitrary constant: members migrating at the same time serialize on this
 * advisory lock.
 */
export const PG_MIGRATION_LOCK = 770_001;
