export const SECOND_MS = 1000;
export const SECONDS_PER_MINUTE = 60;
export const MINUTES_PER_HOUR = 60;
export const HOURS_PER_DAY = 24;
export const MINUTE_MS = SECONDS_PER_MINUTE * SECOND_MS;
export const HOUR_MS = MINUTES_PER_HOUR * MINUTE_MS;
export const DAY_MS = HOURS_PER_DAY * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

/** Upper bounds, exclusive, after which `ago` moves to the next unit. */
export const AGO_SECONDS = 90;
export const AGO_MINUTES = 90;
export const AGO_HOURS = 36;

/** Upper bounds, exclusive, after which `agoInWords` moves to the next unit. */
export const AGO_IN_WORDS_MINUTES = 120;
export const AGO_IN_WORDS_HOURS = 48;

/** Milliseconds per unit of a relative duration such as `24h` or `7d`. */
export const UNIT_MS = Object.freeze({
  m: MINUTE_MS,
  h: HOUR_MS,
  d: DAY_MS,
  w: WEEK_MS,
});

/** How an IPv4 peer of a dual-stack socket is reported: `::ffff:1.2.3.4`. */
export const IPV4_MAPPED_PREFIX = '::ffff:';

export const ERROR_STATUS = Object.freeze({
  E_INVALID: 400,
  E_INVALID_CONTINUATION: 400,
  E_UNAUTHENTICATED: 401,
  E_FORBIDDEN: 403,
  E_NOT_FOUND: 404,
  E_CONFLICT: 409,
  E_RATE_LIMITED: 429,
  E_INTERNAL: 500,
  E_UNAVAILABLE: 503,
});

export const EVENT_TYPES = Object.freeze([
  'job.queued',
  'job.review',
  'job.leased',
  'job.started',
  'job.progress',
  'job.succeeded',
  'job.failed',
  'job.requeued',
  'job.parked',
  'job.cancelled',
  'job.moved',
  'job.updated',
  'queue.cleared',
  'merge.updated',
  'request.posted',
  'request.escalated',
  'request.replied',
  'request.closed',
  'request.reopened',
  'approval.requested',
  'approval.decided',
  'approval.expired',
  'board.updated',
  'orchestrator.state',
  'orchestrator.nudged',
  'orchestrator.restarted',
  'orchestrator.handoff',
  'node.joined',
  'node.left',
  'node.draining',
  'node.capabilities',
  'node.tunnel',
  'leader.changed',
  'runner.updated',
  'runner.message',
  'integration.terms',
  'git.updated',
  'ci.updated',
  'source.updated',
  'settings.changed',
  'messaging.status',
  'messaging.inbound',
  'messaging.notify',
  'webchat.message',
  'notification.read',
  'janitor.pass',
  'daemon.log',
  'alert',
  'alert.changed',
]);

export const ID_PREFIX = Object.freeze({
  job: 'j',
  request: 'r',
  reply: 'rp',
  approval: 'a',
  account: 'ac',
  project: 'p',
  person: 'pe',
  secret: 's',
  token: 't',
  node: 'n',
  usage: 'u',
  sample: 'sm',
  audit: 'au',
  credential: 'c',
  runnerPool: 'rn',
  runnerMessage: 'rm',
  gitAccount: 'ga',
  gitProfile: 'gp',
  fileRemote: 'fr',
  sourceWrite: 'sw',
  webUpload: 'wu',
});

/** Crockford base32, lower case: the alphabet of time-sortable ids. */
export const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';

/** No 0/O, 1/I/L or U so refs survive being read aloud or typed on a phone. */
export const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';

/** Random base32 digits after the 10 time digits of an id. */
export const ID_RANDOM_LENGTH = 12;
export const ID_TIME_LENGTH = 10;

export const MASTER_KEY_BYTES = 32;
export const GCM_NONCE_BYTES = 12;

export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/**
 * The exit codes of a program that could not start, and of one killed by a
 * signal.
 */
export const EXIT_CANNOT_START = 127;
export const EXIT_SIGNALED = 128;
export const MAX_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;

export const DEFAULT_TAIL_BYTES = 4 * 1024 * 1024;

/** The largest file `readTextFile` reads from its start by default. */
export const TEXT_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CHUNK_BYTES = 1024 * 1024;
export const MAX_GUNZIP_BYTES = 256 * 1024 * 1024;

/** Nesting depth past which `redactDeep` returns values unchanged. */
export const MAX_REDACT_DEPTH = 12;

/** Environment variables a child process inherits: none of them secret. */
export const PASSTHROUGH_ENV = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TERM',
  'TMPDIR',
  'TMUX_TMPDIR',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  // Only where Docker listens, such as the agent user's rootless socket set in
  // its unit; access still depends on who may open it.
  'DOCKER_HOST',
]);

export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  'token',
  'apiKey',
  'secret',
  'password',
  'plaintext',
  '*.token',
  '*.apiKey',
  '*.secret',
  '*.secrets',
  '*.password',
  '*.plaintext',
  '*.authorization',
  '*.cookie',
];

/** Maximum text length for a notification submission. */
export const NOTIFICATION_TEXT_LIMIT = 6000;
