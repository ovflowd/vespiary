export const PROVIDER_IDS = /** @type {const} */ ([
  'claude',
  'codex',
  'opencode',
  'grok',
  'perplexity',
]);

export const PLATFORMS = /** @type {const} */ ([
  'whatsapp',
  'telegram',
  'discord',
  'slack',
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

/** Keys a settings patch may never set, so a merge cannot reach a prototype. */
/** The most jobs a node may run at once (`swarm.maxConcurrentJobs`). */
export const MAX_CONCURRENT_JOBS = 256;

/** The most attempts a job may get, configured or per job. */
export const MAX_JOB_ATTEMPTS = 20;

export const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const CONFIG_FILE_NAME = 'config.yaml';
export const SQLITE_FILE_NAME = 'vespiary.db';
export const MASTER_KEY_FILE_NAME = 'master.key';
