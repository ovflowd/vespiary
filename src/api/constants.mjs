/** @import { ErrorCode } from '#core/errors.mjs' */
export const ROLES = /** @type {const} */ ([
  'admin',
  'orchestrator',
  'agent',
  'observer',
  'node',
  'runner',
  'operator',
]);

/**
 * Roles that may call read routes. Not `agent`: a job's agent is the caller
 * most exposed to prompt injection, so it reads only its own job, requests and
 * approvals. `node` tokens only reach the cluster routes. An `operator` reads
 * like an observer over REST; its control is MCP's (docs/mcp.md#roles).
 */
export const READ_ROLES = /** @type {const} */ ([
  'admin',
  'orchestrator',
  'observer',
  'operator',
]);

/**
 * Roles that may use the MCP server: every role but `node`. `runner` tokens
 * reach nothing else: no REST route lists that role.
 */
export const MCP_ROLES = /** @type {const} */ ([
  'admin',
  'orchestrator',
  'agent',
  'observer',
  'runner',
  'operator',
]);

/**
 * HTTPS: the `__Host-` prefix pins the cookie to this exact origin (Secure,
 * Path=/, no Domain).
 */
export const SESSION_COOKIE = '__Host-vsp_session';

/**
 * Plain-HTTP fallback (loopback during development); browsers refuse
 * `__Host-` cookies without HTTPS.
 */
export const SESSION_COOKIE_INSECURE = 'vsp_session';

/**
 * What a dashboard page sends beside the cookie, which every port of the host
 * name receives. An answer that sets the cookie carries it, with the one for
 * the addresses a browser loads by itself (`?view=`, see `sessionProof`).
 */
export const PAGE_KEY_HEADER = 'x-vespiary-key';
export const VIEW_KEY_HEADER = 'x-vespiary-view';

/** The live socket's subprotocol, and how a page's key goes along with it. */
export const LIVE_PROTOCOL = 'vespiary';
export const LIVE_KEY_PROTOCOL = 'vespiary.key.';

export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const BODY_LIMIT = 1024 * 1024;

/** The largest body read for a caller who needs no login. */
export const PUBLIC_BODY_LIMIT = 64 * 1024;

export const RATE_LIMIT = { max: 600, timeWindow: '1 minute' };

/**
 * The requests of one person or token that may be under way at once: answers
 * not sent yet, and work that still goes on. An answer can take megabytes, and
 * the rate limit counts requests, not their size.
 */
export const MAX_IN_PROGRESS = 32;

/**
 * The event streams one person or token may hold open over TCP. A stream nobody
 * reads keeps what was written to it: a whole tail of a log takes megabytes.
 */
export const MAX_OPEN_STREAMS = 32;

export const SSE_KEEPALIVE_MS = 15_000;

/** Where a dashboard page opens the one socket its live streams share. */
export const LIVE_PATH = '/api/v1/live';

/** The largest frame a page may send: it only names a route. */
export const LIVE_FRAME_MAX = 16 * 1024;

/** The streams one socket holds. A page opens a handful. */
export const LIVE_MAX_STREAMS = 64;

/** The sockets one session holds: one per open tab. */
export const LIVE_MAX_SOCKETS = 20;

/**
 * The characters in a piece of a large frame. A stream that sent about as much
 * lets the others have their turn.
 */
export const LIVE_PIECE_CHARS = 8 * 1024;

/**
 * How far a page may be behind, in time: what is under way to it takes about
 * this long, and an event has to wait for that.
 */
export const LIVE_BEHIND_MS = 1000;

/**
 * The least and the most that may be under way to a page: enough to find out
 * how fast its line is, and to fill a fast one. A slow one looks fast for a
 * moment when its answers come late and all at once, so the most stays small.
 */
export const LIVE_WINDOW_BYTES = { min: 16 * 1024, max: 64 * 1024 };

/** What may wait on one socket before its largest stream is ended. */
export const LIVE_QUEUE_BYTES = 4 * 1024 * 1024;

/**
 * Heartbeats in a row a page may leave unanswered. One that lost its network
 * says nothing, and would count as an open socket until TCP gives up on it.
 * It has some minutes, as a phone's network may come back.
 */
export const LIVE_MISSED_PONGS = 20;

/**
 * How much of a log a stream on the socket starts with. It has to fit in
 * `LIVE_QUEUE_BYTES`, and a control character takes six bytes in a frame.
 */
export const LIVE_TAIL_BYTES = 512 * 1024;

/**
 * When a client may ask again for something that is not available yet, such
 * as the chat of a node that just started.
 */
export const RETRY_AFTER_SEC = 2;

/** How often a followed job file is polled for appended lines. */
export const FOLLOW_POLL_MS = 1000;

/** Lines a job output or log request returns without `?tail`. */
export const DEFAULT_TAIL_LINES = 200;

/** Events replayed per page before a stream goes live. */
export const REPLAY_PAGE = 500;

/** How often a replay looks whether its connection takes more. */
export const REPLAY_WAIT_MS = 10;

/**
 * How many pages of `REPLAY_PAGE` events `GET /events/recent` reads back for
 * a caller limited to some projects before it answers with fewer.
 */
export const RECENT_SCAN_PAGES = 4;

/**
 * The jobs, approvals and requests whose project or person one event stream
 * of such a caller remembers.
 */
export const EVENT_SCOPE_CACHE = 5000;

/**
 * How often an open stream (the event feed, a followed job log) checks its
 * caller's session or token, and its person's role and projects, again, and
 * closes once they changed, so the browser reconnects under the new ones.
 */
export const EVENT_SCOPE_RECHECK_MS = 15_000;

/**
 * How much earlier than that a check may come. The timers of the streams take
 * just as long, and a tick a moment early would leave it to the next one.
 */
export const EVENT_SCOPE_EARLY_MS = 1000;

/** The longest `?wait` an approval request may hold the response. */
export const MAX_APPROVAL_WAIT_SEC = 3600;

/** Usage reports cover the last 30 days when no `since` is given. */
export const DEFAULT_USAGE_DAYS = 30;

export const CONTENT_SECURITY_POLICY = {
  useDefaults: false,
  directives: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'"],
    styleSrc: ["'self'"],
    imgSrc: ["'self'", 'data:'],
    fontSrc: ["'self'"],
    connectSrc: ["'self'"],
    objectSrc: ["'none'"],
    baseUri: ["'none'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
  },
};

/**
 * Error codes for the 4xx statuses Fastify and its plugins raise themselves.
 *
 * @type {Record<number, ErrorCode>}
 */
export const STATUS_CODES = {
  400: 'E_INVALID',
  401: 'E_UNAUTHENTICATED',
  403: 'E_FORBIDDEN',
  404: 'E_NOT_FOUND',
  405: 'E_INVALID',
  406: 'E_INVALID',
  409: 'E_CONFLICT',
  413: 'E_INVALID',
  415: 'E_INVALID',
  429: 'E_RATE_LIMITED',
  503: 'E_UNAVAILABLE',
};

export const MAX_LINK_CODE_TTL_SEC = 7 * 86_400;

/** Characters of the base64url SHA-256 an ETag keeps. */
export const ETAG_LENGTH = 27;

/** Smaller answers fit in a packet or two either way. */
export const COMPRESS_MIN_BYTES = 1024;

/** The content types worth compressing: text. */
export const COMPRESSIBLE_TYPE =
  /^(?:text\/(?!event-stream)|application\/(?:json|manifest\+json)|image\/svg\+xml)/;

/**
 * Routes whose answers can carry a credential, a sign-in code or a terminal.
 * They are never compressed: next to text a caller chose, the length of a
 * compressed secret gives it away (BREACH).
 */
export const CREDENTIAL_ROUTE =
  /^\/(?:oauth|mcp)\b|^\/api\/v1\/(?:auth|secrets|tokens|settings|login-sessions|mcp|mcp-servers|environment|backup|cluster\/(?:leased|info|join|tunnel))\b|\/(?:login|qr|pane)\b/;

/** A file under a URL that names its content never changes. */
export const IMMUTABLE = 'public, max-age=31536000, immutable';

/** The most jobs one page of `GET /jobs` returns. */
export const MAX_JOB_PAGE = 1000;

/** The most jobs `GET /jobs?ids=` names. */
export const MAX_JOB_IDS = 200;
/** Deleted job ids an audit entry lists at most. */
export const AUDIT_DELETED_IDS = 100;

/** The most lines `?tail` reads of a job file. */
export const MAX_TAIL_LINES = 100_000;

/** The longest id a route accepts in its path. */
export const MAX_ID_LENGTH = 200;

/** The most samples one time series request returns. */
export const MAX_SAMPLES = 10_000;

/** In-memory static assets skip the API's per-client rate limiter. */
export const STATIC_ROUTE = { config: { rateLimit: false } };

/** Detects a Basic authorization header without parsing its credentials. */
export const BASIC_AUTH_PREFIX = /^Basic\s/i;

/** Bound the time and concurrent lookups used to refresh issues on a job page. */
export const ISSUE_PAGE_TIMEOUT_MS = 2000;
export const ISSUE_PAGE_CONCURRENCY = 4;

/**
 * The GET routes that read in line with the writes, as every other method
 * does. The rest read what is saved, on a SQLite store also while a change is
 * under way (`readForPage`). A route belongs here when what it read decides
 * something: it writes or acts on it, or whoever asked does. A write
 * that happens only if the value it read is still there needs no line:
 * `/notifications` dates its notices with `kv.compareAndSet`.
 *
 * @type {ReadonlySet<string>}
 */
export const IN_LINE_GETS = new Set([
  // Says whether the daemon can save, too.
  '/readyz',

  // Ways in: sessions that are renewed, codes, invites and consent.
  '/oauth/authorize',
  '/api/v1/auth/state',
  '/api/v1/auth/profile',
  '/api/v1/auth/invites',
  '/api/v1/auth/passkeys',
  '/api/v1/auth/sessions',
  '/api/v1/messaging/channels/:id/qr',
  '/api/v1/login-sessions/:id',

  // They stay open. An event between their read and their subscription would
  // be lost, and an access that ended then would go on.
  '/api/v1/live',
  '/api/v1/events',
  '/api/v1/audit/stream',
  '/api/v1/orchestrator/pane/stream',
  '/api/v1/orchestrators/:id/pane/stream',

  // Shown only if no private chat of somebody else is in it.
  '/api/v1/orchestrator/pane',
  '/api/v1/orchestrators/:id/pane',
  '/api/v1/orchestrator/messages',
  '/api/v1/orchestrators/:id/messages',

  // Everything there is, after a passkey.
  '/api/v1/backup',
  '/api/v1/backups/:id/file',

  // Another process acts on the answer: a node, or the gate.
  '/api/v1/cluster/info',
  '/api/v1/cluster/leased',
  '/api/v1/security/gate',

  // They reach another machine with stored rights or logins, and note it.
  '/api/v1/nodes/:id/files',
  '/api/v1/nodes/:id/files/ls',
  '/api/v1/nodes/:id/files/stat',
  '/api/v1/nodes/:id/files/content',
  '/api/v1/sources/git/:account/repos',
  '/api/v1/sources/git/:account/branches',
  '/api/v1/sources/remotes/:id/browse',
]);

/**
 * The pages whose reads may be answered from the store's read cache, for a
 * signed-in browser. A route belongs here when it only shows something. Which
 * tables are kept is the store's to say (`CACHED_TABLES`), so a page may also
 * read rights or approvals: those always come from the database.
 *
 * @type {ReadonlySet<string>}
 */
export const CACHED_GETS = new Set([
  '/api/v1/metrics/overview',
  '/api/v1/status',
  '/api/v1/notifications',
  '/api/v1/approvals',
  '/api/v1/board',
  '/api/v1/capacity',
  '/api/v1/followups',
  '/api/v1/jobs',
  '/api/v1/jobs/:id',
  '/api/v1/jobs/:id/comments',
  '/api/v1/jobs/:id/output',
  '/api/v1/jobs/:id/result',
  '/api/v1/jobs/:id/samples',
  '/api/v1/jobs/:id/usage',
  '/api/v1/merge-queue',
  '/api/v1/nodes',
  '/api/v1/nodes/:id',
  '/api/v1/nodes/:id/samples',
  '/api/v1/projects',
  '/api/v1/projects/:id',
  '/api/v1/projects/:id/checks',
  '/api/v1/queue',
  '/api/v1/review/metrics',
  '/api/v1/tasks',
  '/api/v1/usage',
  '/api/v1/usage/limits',
]);

/**
 * The page cache (`page-cache.mjs`). A page is kept only when computing it took
 * this long, so a small install never sees old numbers.
 */
export const PAGE_CACHE_SLOW_MS = 15;

/** How old a kept page may be and be answered as it is. */
export const PAGE_CACHE_FRESH_MS = 30_000;

/**
 * How old it may be and still be answered, while it is computed again. An older
 * one makes the caller wait.
 */
export const PAGE_CACHE_STALE_MS = 5 * 60_000;

/** How many pages are kept, and the largest one, in bytes. */
export const PAGE_CACHE_ENTRIES = 100;
export const PAGE_CACHE_MAX_BYTES = 1_000_000;
