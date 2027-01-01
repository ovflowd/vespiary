import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';

/** The daemon's periodic tasks. */
export const DEFAULT_INTERVALS = {
  reclaimMs: 15_000,
  expireApprovalsMs: 5_000,
  nodeHeartbeatMs: 15_000,
  housekeepingMs: HOUR_MS,
  storeFilesMs: MINUTE_MS,
  deletedUploadsMs: MINUTE_MS,
  eventTailMs: 1_000,
  clockSyncMs: 15_000,
  sealChatsMs: 10 * MINUTE_MS,
  landingWaitsMs: 30_000,
  settleTasksMs: 5_000,
  settleAllTasksMs: 60_000,
  tokenUseMs: 10_000,
};

/**
 * Offset from the store's clock worth a warning: NTP keeps members far closer.
 */
export const CLOCK_WARN_MS = 2_000;

/**
 * How long a starting daemon waits for its database: one that starts with the
 * machine is up in seconds. A supervisor starts the daemon again after it.
 */
export const STORE_WAIT_MS = 60_000;

/** The pause between two tries. */
export const STORE_RETRY_MS = 5_000;

/**
 * How long a stopping daemon may ask its database. The shipped units and
 * containers allow 30 s for the whole stop, launchd 20. A job that is just
 * saving its commits can add STOP_DRAIN_MS: launchd may then end the daemon as a
 * crash would, and the next start finishes the job.
 */
export const STORE_STOP_MS = 15_000;

/** How long the whole stop may take once the database is out of reach. */
export const FAILED_STOP_MS = 30_000;

/**
 * The status of a daemon that stops to be started again, as to apply a
 * restore. A failure, so that `Restart=on-failure` brings it back.
 */
export const RESTART_EXIT_CODE = 75;

export const PIDFILE_MODE = 0o600;

/** How long after its lease ended a job's last usage report still counts. */
export const USAGE_RECEIPT_TTL_MS = 30 * DAY_MS;

/** How long a module's stop may take before the registry moves on. */
export const STOP_TIMEOUT_MS = 10_000;

/**
 * A leader steps down TTL/2 (10 s) after its last renewal; its modules must
 * stop inside the other half.
 */
export const LEADER_STOP_TIMEOUT_MS = 8_000;

export const SHUTDOWN_SIGNALS = /** @type {const} */ (['SIGTERM', 'SIGINT']);
