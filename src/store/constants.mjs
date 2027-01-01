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

/** The size from which the journal (-wal) is emptied; SQLite starts it again
 * at about 4 MB when nothing reads just then. */
export const JOURNAL_MAX_BYTES = 64 * 1024 ** 2;

/**
 * When emptying the journal is tried again after a read held it up. Writes wait
 * meanwhile, up to SQLITE_BUSY_TIMEOUT_MS, and a backup may read for longer.
 */
export const JOURNAL_RETRY_MS = 60_000;

/** A database without a file, which only its one connection sees. */
export const IN_MEMORY = ':memory:';

/** Threads that answer the reads of pages, besides the one that writes. */
export const SQLITE_READERS = 3;

/**
 * What a database thread may keep for new values, in MB. A search hands every
 * text of the history to JavaScript, and without a limit a thread kept several
 * hundred MB of them.
 */
export const SQLITE_THREAD_YOUNG_MB = 16;

/**
 * CPU time from which a read counts as heavy. Most take below 0.1 ms, searches
 * and totals over a history of 24,000 jobs 80 to 150 ms. With a lower limit the
 * threads for heavy reads had more to do than they could.
 */
export const HEAVY_READ_CPU_MS = 50;

/** How long a statement stays heavy: other parameters may make it fast once. */
export const HEAVY_READ_KEPT_MS = 10 * 60 * 1000;

/**
 * Statements a store remembers the cost of, the longest unused forgotten
 * first. A forgotten one counts as heavy until it ran again.
 */
export const READS_KNOWN = 1000;

/**
 * How long a transaction may take on SQLite, where every other write waits
 * for it. The slowest wait that is meant to be is SQLITE_BUSY_TIMEOUT_MS.
 */
export const LONGEST_TRANSACTION_MS = 60_000;

/**
 * How often the threads are looked at, and how many looks in a row may find one
 * at the same statement before it counts as stuck: 5 minutes. No statement
 * comes close but those not counted (migrations, a rewrite of the file,
 * backups). A wrong restart would cost more than a late one.
 */
export const STUCK_CHECK_MS = 10_000;
export const STUCK_CHECKS = 30;

/** The statement that rewrites the file, which takes as long as the file is large. */
export const SQLITE_REWRITE = /^\s*VACUUM\b/i;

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

/**
 * What a server answers while it starts, stops, has no connection left or is
 * not yet the one that writes after a failover, or when a wait for a lock or a
 * transaction that did nothing took too long: all pass by themselves, unlike a
 * wrong password or database, and nothing was saved.
 */
export const PG_NOT_READY = new Set([
  '57P01',
  '57P02',
  '57P03',
  '53300',
  '25006',
  '55P03',
  '25P03',
]);

/**
 * What the system says of a server that is away. Anything else, such as a
 * certificate that is not trusted or a port that cannot exist, stays the same.
 */
export const PG_NETWORK_ERRORS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

/** The pause between two tries of what waits for the database to be back. */
export const AWAY_RETRY_MS = 1000;

/** Connections a postgres store pools by default. */
export const PG_POOL_SIZE = 10;

/**
 * How long opening a connection may take, sign-in included: three lost
 * packets are sent again within 7 s.
 */
export const PG_CONNECT_MS = 10_000;

/**
 * How long a transaction may do nothing: only the daemon's own work lies
 * between its statements. A member that vanished holds its locks this long, so
 * whoever waits for something, from here down, waits longer than what it may
 * wait for.
 */
export const PG_IDLE_TX_MS = 15_000;

/**
 * How long a statement waits for a lock. Transactions take milliseconds, but
 * every commit with an event queues at one lock, each for a write to disk or
 * for a member that vanished, and others wait for the rows it changed. One
 * limit for all locks, so who waits behind another never gives up first.
 */
export const PG_LOCK_MS = 35_000;

/**
 * How long a caller waits for one of the pool's connections: all of them may
 * wait for the same lock.
 */
export const PG_POOL_WAIT_MS = 40_000;

/**
 * How long a statement may run, its waits for locks included. The slowest
 * searches of a store with 24,000 jobs take under a second, also without a
 * text index.
 */
export const PG_STATEMENT_MS = 60_000;

/**
 * How long to wait for an answer before the network counts as gone. The
 * server gives up first where it still can, and says why.
 */
export const PG_ANSWER_MS = PG_STATEMENT_MS + 5_000;

/**
 * Silence after which the system asks whether the other end is still there:
 * while a long statement runs, nothing else would tell.
 */
export const PG_KEEPALIVE_MS = 10_000;

/**
 * The same from the server, which gives a member up after 40 s: the locks of a
 * migration, which has no other limit, would stay for two hours.
 */
export const PG_SERVER_KEEPALIVE =
  'SET tcp_keepalives_idle = 10; SET tcp_keepalives_interval = 10; SET tcp_keepalives_count = 3';

/** The longest timer there is, for no limit: the driver takes 0 for unset. */
export const PG_NO_LIMIT_MS = 2 ** 31 - 1;

/**
 * For a migration, which takes as long as it takes and may also wait for
 * another member's: an upgrade that runs into a limit would do so at every
 * start.
 */
export const UNLIMITED = Object.freeze({ unlimited: true });

export const PG_LIFT_LIMITS =
  'SET LOCAL statement_timeout = 0; SET LOCAL lock_timeout = 0; SET LOCAL idle_in_transaction_session_timeout = 0';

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

/** The rows a copy of a store reads and writes at a time. */
export const COPY_BATCH = 1000;

/** The most values one statement of either database takes, with room to spare. */
export const COPY_PARAMETERS = 30_000;

/** Reads a store as it is at one moment, however long that takes. */
export const SNAPSHOT = Object.freeze({ unlimited: true, snapshot: true });

/**
 * The tables whose reads for a page may be kept in memory (`read-cache.mjs`). A
 * statement is kept only when every table it names is here, so people and their
 * rights, sign-ins, tokens, secrets, accounts, approvals, settings, `kv`,
 * private chats and what quotes them (events, audit), and the table of a new
 * migration, are always read from the database.
 */
export const CACHED_TABLES = new Set([
  'board',
  'check_history',
  'ci_repair_steps',
  'ci_results',
  'ci_steps',
  'ci_watch',
  'job_comments',
  'job_memory_history',
  'job_prompts',
  'job_relations',
  'job_results',
  'job_search',
  'jobs',
  'legacy_review_series',
  'nodes',
  'projects',
  'review_extensions',
  'samples',
  'usage',
]);

/** How much the read cache holds, and the largest result it takes. */
export const STORE_CACHE_BYTES = 32 * 1024 * 1024;
export const STORE_CACHE_ENTRIES = 5000;
export const STORE_CACHE_ENTRY_BYTES = 1024 * 1024;

/** A statement with longer parameters is not kept: nobody asks it twice. */
export const STORE_CACHE_PARAM_CHARS = 4096;

/** How many statements the read cache remembers the analysis of. */
export const STORE_CACHE_STATEMENTS = 1000;

/**
 * On PostgreSQL an entry ends after this long, for what changed the database
 * without saying so, such as `psql`; a commit without an answer keeps the cache
 * off for as long.
 */
export const PG_CACHE_TTL_MS = 60_000;
export const PG_CACHE_HOLD_MS = 60_000;

/** How long a daemon that is not alone stays off before it looks again. */
export const PG_CACHE_OFF_MS = 1000;

/** A lead seen this recently counts as another server on the database. */
export const PG_CACHE_LEAD_MS = 5 * 60_000;

/** How long a server may take to end a connection this side has closed. */
export const PG_CLOSING_MS = 5000;
