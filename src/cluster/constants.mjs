import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';

export const LEADER_LEASE = 'leader';

export const LABELS_KEPT =
  'the primary leases by the labels it holds for this node, not by cluster.labels: change them with `vespiary nodes labels` on the primary';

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
/** On a satellite, the rules of its primary. */
export const KV_RULES_KEY = 'primary-rules';
/** The satellites that start no jobs, with the start of their daemon. */
export const KV_SANDBOX_KEY = 'sandbox-nodes';
/** The satellites that lease nothing as jobs cannot start there, likewise. */
export const KV_LAUNCH_KEY = 'launch-nodes';
/** The satellites that said their disk is full, by their daemon's start. */
export const KV_DISK_KEY = 'disk-full-nodes';
/** The most of a satellite's reason that an alert repeats. */
export const SANDBOX_REASON_MAX = 1000;
/** The satellites with a damaged clone, likewise. */
export const KV_CLONE_KEY = 'clone-nodes';

/** How often a satellite heartbeats to its primary. */
export const HEARTBEAT_MS = 15_000;
/** How much of a problem with what the primary asks a heartbeat reports. */
export const PROBLEM_CHARS = 500;
export const RETRY_MIN_MS = 2_000;
export const RETRY_MAX_MS = 60_000;

/** Failed rounds after which a satellite logs at warn level again. */
export const WARN_EVERY_FAILURES = 20;

/** The default timeout of a call to the primary. */
export const PRIMARY_TIMEOUT_MS = 30_000;

/**
 * Where a node finds a primary it cannot open itself: on its own loopback, at
 * the end of the SSH connection the primary holds to it.
 */
export const FORWARD_PORT = 17_700;

/** The longest a node waits before it tries its primary there again. */
export const FORWARD_RETRY_MAX_MS = 15_000;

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

/** Records a node with the database at hand saves in one transaction. */
export const RECORDS_PER_WRITE = 40;

/** How long a node collects usage and samples before it sends them. */
export const RECORD_BATCH_MS = 10_000;
/** Records waiting at which they are sent without waiting for the time. */
export const RECORD_BATCH_SIZE = 200;
/** Samples a node keeps while they cannot be sent. The oldest go first. */
export const RECORD_BUFFER_MAX = 5000;
/** Tries of a batch the receiver fails on before it is dropped. */
export const RECORD_BATCH_TRIES = 10;
/** The oldest usage of a batch counts as. Older samples are left out. */
export const RECORD_MAX_AGE_MS = 60 * MINUTE_MS;
/** A batch that hangs gives way, so that a job's result is not held up. */
export const RECORD_TIMEOUT_MS = 10_000;

/** How long a stopping node waits for its last batch. */
export const RECORD_STOP_MS = 3000;

/** Where a node opens its tunnel, on the primary's TCP listener. */
export const TUNNEL_PATH = '/api/v1/cluster/tunnel';

/**
 * The primary pings every tunnel this often, under the 30 s idle timeout of
 * common proxies, and drops one that missed the previous pong.
 */
export const TUNNEL_PING_MS = 15_000;

/** A node that heard no ping for this long reconnects. */
export const TUNNEL_SILENCE_MS = 45_000;

/** How long a new tunnel may take to say hello. */
export const TUNNEL_HELLO_MS = 10_000;

/** Reconnect backoff, as the design and the HTTPS rounds use. */
export const TUNNEL_RETRY_MIN_MS = 2_000;
export const TUNNEL_RETRY_MAX_MS = 60_000;

/**
 * The largest frame the primary accepts from a node: a request body is capped
 * at the API's 1 MiB anyway, and an answer to the primary carries at most
 * `TUNNEL_LOG_BYTES` of log text, which JSON escaping can grow.
 */
export const TUNNEL_NODE_FRAME_MAX = 4 * 1024 * 1024;

/** The largest frame a node accepts from the primary (lease answers). */
export const TUNNEL_PRIMARY_FRAME_MAX = 16 * 1024 * 1024;

/** The most log text one `logs` call returns. */
export const TUNNEL_LOG_BYTES = 512 * 1024;

/** Calls in flight on one tunnel, each way. */
export const TUNNEL_MAX_IN_FLIGHT = 64;

/** The default timeout of a call from the primary to a node. */
export const TUNNEL_CALL_TIMEOUT_MS = 15_000;

/** Round trips kept per tunnel for its latency: 10 minutes of pings. */
export const TUNNEL_LATENCY_SAMPLES = 40;

/** Disconnects kept per tunnel, newest first. */
export const TUNNEL_DISCONNECT_HISTORY = 10;

/** Ops or API paths counted per tunnel; any more share one row. */
export const TUNNEL_CALL_KEYS = 64;

/**
 * Nodes whose tunnel stats the primary keeps: past it, the down node quiet
 * the longest is forgotten. Connected nodes are always kept, so a cluster
 * with more open tunnels than this keeps one entry per tunnel.
 */
export const TUNNEL_STATS_NODES = 1024;

/** The primary serves `/cluster/git/grant` and `/cluster/git/release`. */
export const GIT_GRANTS_FEATURE = 'git-grants';

/**
 * The primary takes the ops a node answers in its tunnel hello, and sends a
 * node only ops it announced or every node knows.
 */
export const TUNNEL_OPS_FEATURE = 'tunnel-ops';

/** The primary accepts nameFromHost and resolves duplicate defaults. */
export const NODE_NAME_FEATURE = 'node-name-from-host';

/** Completion and failure calls can bind a wrapper for usage reconciliation. */
export const USAGE_SETTLEMENT_FEATURE = 'usage-settlement';
/** The primary records which account a job ran on. */
export const ACCOUNT_USE_FEATURE = 'account-use';
export const ACCOUNT_LABEL_FEATURE = 'account-label';

/** The primary stores what ended a job. */
export const FAILURE_KIND_FEATURE = 'failure-kind';
export const CHECK_RUNS_FEATURE = 'check-runs';
/** The primary keeps what a runner printed about its tests from agents. */
export const SEEN_TESTS_FEATURE = 'seen-tests';
export const GATE_FAILURE_SUMMARY_FEATURE = 'gate-failure-summary';

/**
 * What this primary serves beyond the base satellite API, so a newer
 * satellite skips what an older primary lacks instead of calling a route it
 * does not have (over the tunnel, an unknown route closes the tunnel).
 */
export const CPU_FEATURE = 'job-cpu';
export const MEMORY_POOL_FEATURE = 'memory-pool';

export const TERMS_FEATURE = 'lease-terms';
export const LEASE_PROTOCOL = 1;
export const ROLLOUT_FEATURE = 'cluster-update';
/** A lease can name projects the node takes no job of. */
export const HELD_PROJECTS_FEATURE = 'lease-held-projects';
/** The primary serves `/cluster/node-token`. */
export const JOIN_CODES_FEATURE = 'join-codes';

/** The primary sends its rules with every node heartbeat. */
export const PRIMARY_RULES_FEATURE = 'primary-rules';

/** The primary says what a held job waits for: sub-jobs and approvals. */
export const JOB_WAITS_FEATURE = 'job-waits';

/** The primary takes usage and samples together at `/cluster/records`. */
export const RECORD_BATCHES_FEATURE = 'record-batches';

/**
 * The primary answers `/cluster/copy`: what a node keeps to show while its
 * primary is away.
 */
export const NODE_COPY_FEATURE = 'node-copy';
/** On a satellite, its copy of the primary's projects and jobs. */
export const KV_COPY_KEY = 'primary-copy';
/** The most projects, open jobs, finished jobs and bytes of one copy. */
export const COPY_PROJECTS = 50;
export const COPY_OPEN_JOBS = 200;
export const COPY_FINISHED_JOBS = 50;
export const COPY_BYTES = 256 * 1024;
export const COPY_TITLE_CHARS = 200;
/** A project is in a node's copy this long after it last ran one of its jobs. */
export const COPY_RECENT_MS = 7 * DAY_MS;
/** A node asks with every fourth heartbeat, once a minute. */
export const COPY_EVERY_BEATS = 4;
/** A call that hangs gives way, so that the next heartbeat is not held up. */
export const COPY_TIMEOUT_MS = 10_000;
/** After this long without an answer the dashboard says so. */
export const COPY_STALE_MS = 3 * MINUTE_MS;
/** After this long without an answer a node deletes its copy. */
export const COPY_MAX_AGE_MS = DAY_MS;
/** How often a node saves that its unchanged copy was confirmed. */
export const COPY_CONFIRM_MS = HOUR_MS;

/**
 * The primary takes `agentTrailer` in a lease: the node fills in `{agent}` in a
 * commit trailer. One that does not say gets no writing job that needs it.
 */
export const AGENT_TRAILER_FEATURE = 'agent-trailer';

export const PRIMARY_FEATURES = Object.freeze([
  ROLLOUT_FEATURE,
  GIT_GRANTS_FEATURE,
  TUNNEL_OPS_FEATURE,
  NODE_NAME_FEATURE,
  USAGE_SETTLEMENT_FEATURE,
  MEMORY_POOL_FEATURE,
  CPU_FEATURE,
  TERMS_FEATURE,
  ACCOUNT_USE_FEATURE,
  JOIN_CODES_FEATURE,
  PRIMARY_RULES_FEATURE,
  ACCOUNT_LABEL_FEATURE,
  FAILURE_KIND_FEATURE,
  CHECK_RUNS_FEATURE,
  GATE_FAILURE_SUMMARY_FEATURE,
  JOB_WAITS_FEATURE,
  SEEN_TESTS_FEATURE,
  RECORD_BATCHES_FEATURE,
  NODE_COPY_FEATURE,
  HELD_PROJECTS_FEATURE,
  AGENT_TRAILER_FEATURE,
]);
