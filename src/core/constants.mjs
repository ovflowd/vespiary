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

/**
 * Where a cloud hands a machine's credentials to any process that asks: the
 * link-local ranges, and the services outside them. The Helm chart
 * (`networkPolicy.egress.except`) and the Coder Azure template repeat them.
 */
export const METADATA_ADDRESSES = Object.freeze([
  '169.254.0.0/16',
  'fe80::/10',
  // AWS, Google Cloud and Oracle Cloud over IPv6.
  'fd00:ec2::254/128',
  'fd20:ce::254/128',
  'fd00:c1::a9fe:a9fe/128',
  // Alibaba Cloud, and Azure's wire server.
  '100.100.100.200/32',
  '168.63.129.16/32',
]);

/**
 * What Vespiary's own system units deny. A router's nameserver and other
 * neighbours often have a link-local IPv6 address, so of those only the one
 * of OpenStack's metadata service.
 */
export const UNIT_DENIED = Object.freeze(
  METADATA_ADDRESSES.map(range =>
    range === 'fe80::/10' ? 'fe80::a9fe:a9fe/128' : range
  )
);

/**
 * The line of the units that run remote runners' sessions. Only the system
 * manager enforces it: a user manager may not load the filter.
 */
export const METADATA_DENY = `IPAddressDeny=${METADATA_ADDRESSES.join(' ')}`;

/**
 * The line of the daemon's unit, where the orchestrator runs, and of the units
 * of jobs and of reviews.
 */
export const UNIT_METADATA_DENY = `IPAddressDeny=${UNIT_DENIED.join(' ')}`;

export const ERROR_STATUS = Object.freeze({
  E_INVALID: 400,
  E_INVALID_CONTINUATION: 400,
  E_UNAUTHENTICATED: 401,
  E_FORBIDDEN: 403,
  // After E_FORBIDDEN: a client reads a bare 403 as the first code with it.
  E_CONFIRM: 403,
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
  'job.limits',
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
  'data.changed',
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
  group: 'gr',
  secret: 's',
  pushDevice: 'pd',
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
  gitLink: 'gl',
  fileRemote: 'fr',
  sourceWrite: 'sw',
  webUpload: 'wu',
  conversation: 'wc',
  task: 'tk',
  board: 'bd',
  boardColumn: 'bc',
  goal: 'go',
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

/** How long what a command started has to end before it is killed. */
export const KILL_GRACE_MS = 2 * SECOND_MS;
export const KILL_POLL_MS = 20;

/**
 * The exit codes of a program that is not executable, of one that could not
 * start, and of one killed by a signal.
 */
export const EXIT_NOT_EXECUTABLE = 126;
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

/**
 * Git shows the real commits, not replacements for them, to every job and
 * review of a shared clone.
 */
export const REAL_COMMITS_ENV = Object.freeze({
  GIT_NO_REPLACE_OBJECTS: '1',
  // Git warns about an empty file, not about one that cannot exist.
  GIT_GRAFT_FILE: '/dev/null/none',
});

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
  // Node.js uses a proxy only with this switch.
  'NODE_USE_ENV_PROXY',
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
  'req.headers["x-vespiary-key"]',
  'req.headers["x-vespiary-backup-key"]',
  'req.headers["sec-websocket-protocol"]',
  'res.headers["set-cookie"]',
  'res.headers["x-vespiary-key"]',
  'res.headers["x-vespiary-view"]',
  'headers.authorization',
  'headers.cookie',
  'headers["x-vespiary-key"]',
  'headers["x-vespiary-backup-key"]',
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

// Here, as the hook gate protects them and loads little else.
/** The file in the data directory with the key that encrypts backups. */
export const BACKUP_KEY_FILE = 'backup.key';

/** The file in the data directory that holds a restore to apply. */
export const RESTORE_PENDING_FILE = 'restore-pending.json';
