export const PROVIDER_IDS = /** @type {const} */ ([
  'claude',
  'codex',
  'opencode',
  'grok',
  'copilot',
  'perplexity',
  'ollama',
  'mlx',
]);

/**
 * Providers that run a model on the node itself: they need no account, and
 * one GPU runs one job at a time unless told otherwise.
 */
export const LOCAL_PROVIDER_IDS = /** @type {const} */ (['ollama', 'mlx']);

export const PLATFORMS = /** @type {const} */ ([
  'whatsapp',
  'telegram',
  'discord',
  'slack',
]);

/** The kinds of approval a private chat may be allowed to approve. */
export const PRIVATE_ANSWER_KINDS = /** @type {const} */ ([
  'commands',
  'edits',
  'requests',
  'tools',
  'other',
]);

export const SECRET_REF = /^secret:[a-z]+_[0-9a-z]+$/;

export const LOG_LEVELS = /** @type {const} */ ([
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
]);

export const CLUSTER_MODES = /** @type {const} */ ([
  'standalone',
  'member',
  'satellite',
]);

/**
 * How a satellite reaches its primary: one outbound WebSocket that carries
 * its calls both ways (falling back to HTTPS while it is down), or plain
 * HTTPS polling only, which cannot carry calls from the primary to the node.
 */
export const CLUSTER_TRANSPORTS = /** @type {const} */ (['tunnel', 'https']);

/**
 * What a node may do, each optional: run agent jobs, host remote runners,
 * share files (docs/design/unified-nodes.md).
 */
export const NODE_CAPABILITIES = /** @type {const} */ ([
  'agents',
  'runners',
  'files',
]);

/**
 * The capabilities each platform can serve. The runner supervisor needs
 * systemd and POSIX users, so only Linux hosts runners. macOS runs agent jobs
 * of the providers `PLATFORM_JOB_PROVIDERS` allows it; any platform the node
 * agent runs on can share files.
 */
export const PLATFORM_CAPABILITIES = Object.freeze({
  linux: NODE_CAPABILITIES,
  darwin: /** @type {const} */ (['agents', 'files']),
  win32: /** @type {const} */ (['files']),
});

/**
 * The providers whose jobs a node with `agents` runs, by platform. Off Linux
 * the executor has no agent user, systemd unit or cgroup accounting: it starts
 * jobs detached, as the daemon's user. A Mac is there for its Apple-silicon
 * GPU, so it runs local models (OpenCode against Ollama or MLX), which have no
 * sandbox or gate on any platform, and leaves the rest to Linux nodes.
 */
export const PLATFORM_JOB_PROVIDERS = Object.freeze({
  linux: PROVIDER_IDS,
  darwin: LOCAL_PROVIDER_IDS,
});

/** Keys a settings patch may never set, so a merge cannot reach a prototype. */
/** The most jobs a node may run at once (`swarm.maxConcurrentJobs`). */
export const MAX_CONCURRENT_JOBS = 256;

/** The most attempts a job may get, configured or per job. */
export const MAX_JOB_ATTEMPTS = 20;
export const MAX_REVIEW_ROUNDS = 20;
/** The most rounds one automatic extension adds. */
export const MAX_EXTEND_ROUNDS = 8;

export const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const CONFIG_FILE_NAME = 'config.yaml';
export const SQLITE_FILE_NAME = 'vespiary.db';
export const MASTER_KEY_FILE_NAME = 'master.key';

/** The largest config.yaml root's installers read. */
export const MAX_CONFIG_BYTES = 256 * 1024;

/**
 * The node and job label that marks GPU work: a job with it runs only on a
 * node with it, and counts against that node's `cluster.gpuCapacity`.
 */
export const GPU_LABEL = 'gpu';

/**
 * How long a passkey confirmation counts, in minutes: unless an owner set
 * otherwise (`dashboard.confirmationMinutes`), and at the longest.
 */
export const DEFAULT_CONFIRM_MINUTES = 10;
export const MAX_CONFIRM_MINUTES = 60;
