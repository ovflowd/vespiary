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
};

/**
 * Offset from the store's clock worth a warning: NTP keeps members far closer.
 */
export const CLOCK_WARN_MS = 2_000;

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
