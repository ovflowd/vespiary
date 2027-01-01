/**
 * Disk pressure levels, from least to most aggressive; a level's index picks
 * its entry in the per-level tables.
 */
export const LEVELS = /** @type {const} */ (['normal', 'pressure', 'critical']);

/** The thresholds `pressureLevel` uses when the settings give none. */
export const DEFAULT_THRESHOLDS = Object.freeze({
  diskPressurePct: 75,
  diskCriticalPct: 90,
});

/** How often a full pass runs while the disk is not under pressure. */
export const FULL_EVERY_HOURS = 8;

/** Per level: hours a log sits idle before it is gzipped. */
export const LOG_GZIP_HOURS = [8, 4, 2];

/**
 * Per level: hours a worktree that stays sits idle before it gives up what an
 * install or a build brings back. A shorter `worktreeIdleHours` counts instead.
 */
export const RECLAIM_IDLE_HOURS = [Infinity, 2, 0.25];

/** Per level: the most days a log is kept, whatever the settings say. */
export const LOG_RETENTION_CAP_DAYS = [Infinity, 7, 2];

/**
 * Per level: hours a stopped container or an unused image must be old before
 * docker prunes it.
 */
export const DOCKER_AGE_HOURS = [8, 4, 1];

/**
 * Per level: the build cache docker keeps, as a cap on the setting (null: the
 * setting itself).
 */
export const BUILD_CACHE_CAP_GB = [null, 3, 0];

/** Logs this small are not worth gzipping. */
export const GZIP_MIN_BYTES = 4096;

/** What gzip is estimated to save of a log, for the report. */
export const GZIP_SAVING = 0.85;

/** Job states whose directories may still be in use. */
export const ACTIVE_JOB_STATES = new Set(['queued', 'leased', 'running']);

/** The log files of a job's directory. */
export const JOB_LOG_FILES = ['output.jsonl', 'stderr.log', 'setup.log'];

/** The log files of the logs directory, plain or gzipped. */
export const LOG_FILE = /\.(?:log|jsonl)(?:\.gz)?$/;

/**
 * The most entries a size scan visits before it settles for what it counted.
 */
export const SIZE_SCAN_LIMIT = 200_000;

/** How deep a scan for the newest change in a tree goes. */
export const MTIME_DEPTH = 3;

/**
 * Directories a scan for the newest change skips: dependencies and git's own
 * files are not the agent's work.
 */
export const MTIME_SKIP = new Set(['node_modules', '.git']);

/** Time limits of one git command and of one docker prune. */
export const COMMAND_TIMEOUT_MS = 120_000;
export const DOCKER_TIMEOUT_MS = 900_000;

/** The `docker ... prune` summary line that says how much it freed. */
export const RECLAIMED = /Total(?: reclaimed space)?:\s*([0-9.]+\s?[kKMGT]?B)/g;

/** The janitor's key-value namespace: per-node state and the last report. */
export const KV_NAMESPACE = 'janitor';

/**
 * How often the scheduled pass runs, and how long after start the first one
 * waits.
 */
export const INTERVAL_MS = 3_600_000;
export const FIRST_RUN_DELAY_MS = 10 * 60_000;

/** The least time between two disk alerts of one node. */
export const ALERT_COOLDOWN_MS = 6 * 3_600_000;

/**
 * How long the primary waits for a satellite's pass over its tunnel: a pass
 * runs git in every idle worktree and may prune Docker.
 */
export const JANITOR_CALL_TIMEOUT_MS = 10 * 60_000;
