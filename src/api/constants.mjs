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

export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const BODY_LIMIT = 1024 * 1024;

export const RATE_LIMIT = { max: 600, timeWindow: '1 minute' };

export const SSE_KEEPALIVE_MS = 15_000;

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
