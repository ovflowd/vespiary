import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';

/**
 * Older grants carry one role. New grants also record a permission list.
 */
export const OAUTH_ROLES = /** @type {const} */ ([
  'observer',
  'operator',
  'admin',
]);

/**
 * The scope prefix of the API tokens OAuth issues (`oauth:<client id>`).
 * Such a token works on `/mcp` only: that is the resource it was issued for.
 */
export const OAUTH_SCOPE_PREFIX = 'oauth:';

/** The id prefix of registered clients. */
export const CLIENT_ID_PREFIX = 'oc';

/**
 * The id prefix of a grant: what one consent gave one client, carried from
 * its code through every refresh, so a replayed code or refresh token
 * revokes all of it.
 */
export const GRANT_ID_PREFIX = 'og';

export const PATHS = Object.freeze({
  resource: '/mcp',
  protectedResource: '/.well-known/oauth-protected-resource',
  authorizationServer: '/.well-known/oauth-authorization-server',
  authorize: '/oauth/authorize',
  token: '/oauth/token',
  register: '/oauth/register',
  revoke: '/oauth/revoke',
});

/** Where a client authenticates with HTTP Basic instead of a bearer token. */
export const CLIENT_AUTH_PATHS = new Set(
  /** @type {string[]} */ ([PATHS.token, PATHS.revoke])
);

export const KV = Object.freeze({
  clients: 'oauth.clients',
  requests: 'oauth.requests',
  codes: 'oauth.codes',
  refresh: 'oauth.refresh',
  used: 'oauth.used',
  /**
   * The sign-in each access token came from, by token id: a token replaced
   * since is in no refresh token's record. Pruned along with its token.
   */
  access: 'oauth.access',
  // What a grant with switches is kept in. Versions before switches never read
  // these, so one answers "page expired" or `invalid_grant` instead of issuing
  // a token that reads all its person reads.
  narrowedRequests: 'oauth.requests.2',
  narrowedCodes: 'oauth.codes.2',
  narrowedRefresh: 'oauth.refresh.2',
});

/**
 * Beside each refresh token with switches, a mark in `KV.refresh` under this
 * and its key. A restore by an older version empties that namespace and not the
 * new one, so a refresh token without its mark has ended.
 */
export const TWIN_PREFIX = 'narrowed:';

/** An access token lives an hour; the client refreshes it. */
export const ACCESS_TTL_MS = HOUR_MS;

/** A refresh token lives 30 days and is replaced on every use. */
export const REFRESH_TTL_MS = 30 * DAY_MS;

/** An authorization code is redeemed within a minute, once. */
export const CODE_TTL_MS = MINUTE_MS;

/** The consent page must be answered within 10 minutes. */
export const REQUEST_TTL_MS = 10 * MINUTE_MS;

/** A registered client never authorized within a day is forgotten. */
export const UNUSED_CLIENT_TTL_MS = DAY_MS;

/**
 * How often expired codes, requests, refresh tokens and their tombstones,
 * and clients never used, are dropped.
 */
export const OAUTH_SWEEP_MS = HOUR_MS;

/**
 * Registered clients at most. Past it, a registration forgets the oldest
 * client that never got a token, and is refused when every client has.
 */
export const MAX_CLIENTS = 200;

/** Dynamic registrations per address and minute. */
export const REGISTER_RATE_LIMIT = { max: 10, timeWindow: '1 minute' };

/** Form bodies (consent and token requests) are small. */
export const FORM_BODY_LIMIT = 64 * 1024;

/** The longest OAuth parameter accepted; codes and URIs are far shorter. */
export const MAX_PARAM_LENGTH = 4096;

/**
 * Redirect URI schemes no client may register: script and local ones, the
 * URL standard's special schemes other than http and https, and schemes a
 * browser hands to mail, phone or its own pages rather than to an app. A
 * native app's private-use scheme passes (RFC 8252 §7.1), with or without
 * the reverse domain the RFC asks for, since clients such as Cursor
 * (`cursor://`) register one without.
 */
export const REFUSED_SCHEMES = new Set([
  'javascript:',
  'data:',
  'file:',
  'vbscript:',
  'blob:',
  'about:',
  'ftp:',
  'ws:',
  'wss:',
  'filesystem:',
  'view-source:',
  'mailto:',
  'tel:',
  'sms:',
]);

/** Hosts an `http:` redirect URI may use (native apps on this machine). */
export const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export const CLIENT_AUTH_METHODS = /** @type {const} */ ([
  'none',
  'client_secret_post',
  'client_secret_basic',
]);

/** A PKCE code verifier (RFC 7636 §4.1). */
export const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/** Help link published in the authorization server metadata. */
export const OAUTH_DOCS_URL =
  'https://github.com/ovflowd/vespiary/blob/main/docs/mcp.md';
