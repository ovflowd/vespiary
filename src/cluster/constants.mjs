export const LEADER_LEASE = 'leader';

/**
 * Spec §14: TTL 20 s, renewed every 5 s; a leader that cannot renew for more
 * than TTL/2 steps down, which leaves the other half of the TTL for its
 * leader-only modules to stop (`LEADER_STOP_TIMEOUT_MS` in modules.mjs)
 * before a peer may take over.
 */
export const ELECTION_DEFAULTS = Object.freeze({
  ttlMs: 20_000,
  renewMs: 5_000,
});

/** Nodes heartbeat every 15 s; four missed beats make a node stale. */
export const STALE_AFTER_MS = 60_000;

/** How often the leader checks for stale nodes. */
export const MONITOR_MS = 15_000;

export const KV_NAMESPACE = 'cluster';
export const KV_STALE_KEY = 'stale-nodes';

/** How often a satellite heartbeats to its primary. */
export const HEARTBEAT_MS = 15_000;
export const RETRY_MIN_MS = 2_000;
export const RETRY_MAX_MS = 60_000;

/** Failed rounds after which a satellite logs at warn level again. */
export const WARN_EVERY_FAILURES = 20;

/** The default timeout of a call to the primary. */
export const PRIMARY_TIMEOUT_MS = 30_000;

/** The timeout of `vespiary init --join` checking its primary. */
export const JOIN_TIMEOUT_MS = 15_000;

/**
 * Under the executor's heartbeat period (15 s): a renewal that hangs gives way
 * to the next one instead of holding up every renewal until the lease fence
 * stops the node's jobs.
 */
export const LEASE_HEARTBEAT_TIMEOUT_MS = 10_000;

export const NODE_TOKEN = /^vsp_[a-z]+_[0-9a-z]+_[A-Za-z0-9_-]{20,}$/;

/** Doublings after which the retry backoff stops growing. */
export const MAX_BACKOFF_STEPS = 10;

/** Rows a satellite may send in one usage or samples call. */
export const MAX_RECORDS = 500;
