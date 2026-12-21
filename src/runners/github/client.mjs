import { createSign } from 'node:crypto';

import { VespiaryError } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { parseJsonOrNull } from '#core/text.mjs';
import { hasRateLimitMessage } from '#git/github-rate-limit.mjs';

import {
  API_TIMEOUT_MS,
  GITHUB_API_VERSION,
  MIN_RATE_LIMIT_MS,
} from './constants.mjs';

/**
 * @import {
 *   ApiResponse,
 *   GithubClient,
 *   GithubCredential,
 *   GithubDeps,
 *   GithubScope,
 * } from './types.d.ts'
 */

/** The longest GitHub error message kept; it never holds a credential. */
const MAX_MESSAGE = 300;

/** An installation token is renewed this long before it expires. */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

/**
 * A GitHub App's JWT: RS256, issued a minute in the past for clock skew and
 * valid for nine minutes, as GitHub allows ten at most.
 *
 * @param {{ appId: number | string, privateKey: string }} app - The App
 * @param {number} now - The time, in ms
 * @returns {string} The JWT
 */
export const appJwt = (app, now) => {
  const iat = Math.floor(now / 1000) - 60;
  const header = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT' })
  ).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ iat, exp: iat + 600 - 60, iss: String(app.appId) })
  ).toString('base64url');
  const signer = createSign('RSA-SHA256');

  signer.update(`${header}.${payload}`);

  return `${header}.${payload}.${signer.sign(app.privateKey, 'base64url')}`;
};

/**
 * GitHub's own words for an error, bounded.
 *
 * @param {any} body - The answer's body
 * @param {string} [token] - The credential sent
 * @returns {string} The message
 */
const messageOf = (body, token) =>
  scrubText(
    typeof body?.message === 'string' ? body.message : 'no message',
    MAX_MESSAGE,
    token
  );

/**
 * Whether an answer is a rate limit, and how long to wait: `retry-after`,
 * then `x-ratelimit-reset`, else at least a minute, as GitHub asks.
 *
 * @param {ApiResponse} response - The answer
 * @param {number} now - The time, in ms
 * @returns {number | null} The wait in ms, or null when not a rate limit
 */
export const rateLimitWait = (response, now) => {
  const { status, headers, body } = response;
  const retryAfter = headers.get('retry-after');
  const remaining = headers.get('x-ratelimit-remaining');
  const limited =
    status === 429 ||
    (status === 403 &&
      (retryAfter !== null || remaining === '0' || hasRateLimitMessage(body)));

  if (!limited) {
    return null;
  }

  if (retryAfter !== null && /^\d+$/.test(retryAfter)) {
    return Math.max(Number(retryAfter) * 1000, 1000);
  }

  const reset = headers.get('x-ratelimit-reset');

  if (remaining === '0' && reset !== null && /^\d+$/.test(reset)) {
    return Math.max(Number(reset) * 1000 - now, 1000);
  }

  return MIN_RATE_LIMIT_MS;
};

/**
 * The error for a failed answer. A 403 or 404 names the permission the call
 * needs; GitHub hides resources a credential may not see behind 404.
 *
 * @param {string} what - The call, as `METHOD path`
 * @param {ApiResponse} response - The answer
 * @param {{ need?: string, now: number, auth: string | null }} context - The permission the call
 * needs and the time
 * @returns {VespiaryError} The error
 */
const apiError = (what, response, { need, now, auth }) => {
  const wait = rateLimitWait(response, now);
  const token = auth?.replace(/^\S+\s+/, '');
  const message = messageOf(response.body, token);
  const accepted = response.headers.get('x-accepted-github-permissions');

  if (wait !== null) {
    return new VespiaryError(
      'E_RATE_LIMITED',
      `GitHub rate limit on ${what}: waiting ${Math.ceil(wait / 1000)} s`,
      { details: { retryAfterMs: wait } }
    );
  }

  if (response.status === 401) {
    return new VespiaryError(
      'E_UNAUTHENTICATED',
      `GitHub refused the credential on ${what} (${message}): it is wrong, expired or revoked`
    );
  }

  if (response.status === 403 || response.status === 404) {
    const missing = need ? `missing permission ${need}` : 'missing permission';
    const hint = accepted
      ? `; GitHub accepts: ${scrubText(accepted, MAX_MESSAGE, token)}`
      : '';

    return new VespiaryError(
      response.status === 403 ? 'E_FORBIDDEN' : 'E_NOT_FOUND',
      `GitHub ${response.status} on ${what}: ${missing}${hint} (${message})`,
      { details: { status: response.status, need: need ?? null } }
    );
  }

  if (response.status === 409 || response.status === 422) {
    return new VespiaryError(
      'E_CONFLICT',
      `GitHub ${response.status} on ${what}: ${message}`,
      { details: { status: response.status } }
    );
  }

  return new VespiaryError(
    'E_UNAVAILABLE',
    `GitHub ${response.status} on ${what}: ${message}`,
    { details: { status: response.status } }
  );
};

/**
 * Sends one request and reads its JSON body. Network failures become
 * `E_UNAVAILABLE`; the credential is never part of a message.
 *
 * @param {GithubDeps} deps - fetch and the API's base URL
 * @param {{ method: string, path: string, auth: string | null,
 * body?: unknown, etag?: string | null }} request - The request
 * @returns {Promise<ApiResponse>} The answer
 */
const send = async (deps, request) => {
  /** @type {Record<string, string>} */
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': GITHUB_API_VERSION,
    'user-agent': 'vespiary-runners',
  };

  if (request.auth) {
    headers.authorization = request.auth;
  }

  if (request.etag) {
    headers['if-none-match'] = request.etag;
  }

  if (request.body !== undefined) {
    headers['content-type'] = 'application/json';
  }

  const token = request.auth?.replace(/^\S+\s+/, '');
  let text;
  let response;

  try {
    response = await deps.fetch(`${deps.apiUrl}${request.path}`, {
      method: request.method,
      headers,
      body:
        request.body === undefined ? undefined : JSON.stringify(request.body),
      redirect: 'error',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    throw new VespiaryError(
      'E_UNAVAILABLE',
      `GitHub unreachable on ${request.method} ${request.path}: ${scrubText(reason, MAX_MESSAGE, token)}`
    );
  }

  const body = parseJsonOrNull(text);

  return { status: response.status, headers: response.headers, body };
};

/**
 * A GitHub REST client for one pool's credential: a fine-grained token as
 * it is, or a GitHub App's installation token, looked up for the pool's
 * scope and renewed before it expires. Answers outside 2xx and 304 throw.
 *
 * @param {GithubDeps} deps - fetch, the API's base URL and the clock
 * @param {GithubCredential} credential - The pool's credential
 * @param {GithubScope} scope - The pool's scope
 * @returns {GithubClient} The client
 */
export const createGithubClient = (deps, credential, scope) => {
  /** @type {{ token: string, expiresAt: number } | null} */
  let installation = null;

  /**
   * Sends a request and throws on a failure.
   *
   * @param {{ method: string, path: string, auth: string | null,
   * body?: unknown, etag?: string | null, need?: string }} request - The
   * request
   * @returns {Promise<ApiResponse>} The answer
   */
  const call = async request => {
    const response = await send(deps, request);

    if (response.status >= 400) {
      throw apiError(`${request.method} ${request.path}`, response, {
        need: request.need,
        auth: request.auth,
        now: deps.now(),
      });
    }

    return response;
  };

  /**
   * The Authorization header: the token, or a fresh installation token.
   *
   * @returns {Promise<string>} The header
   */
  const authorization = async () => {
    if (credential.type === 'token') {
      return `Bearer ${credential.token}`;
    }

    const now = deps.now();

    if (installation && installation.expiresAt - TOKEN_MARGIN_MS > now) {
      return `Bearer ${installation.token}`;
    }

    const jwt = `Bearer ${appJwt(credential, now)}`;
    let id = credential.installationId;

    if (id === undefined) {
      const found = await call({
        method: 'GET',
        path: `${scope.base}/installation`,
        auth: jwt,
        need: `an installation of the GitHub App on ${scope.base.slice(1)}`,
      });

      id = Number(found.body?.id);
    }

    const minted = await call({
      method: 'POST',
      path: `/app/installations/${id}/access_tokens`,
      auth: jwt,
      need: 'the GitHub App installation',
    });
    const expires = Date.parse(String(minted.body?.expires_at ?? ''));

    installation = {
      token: String(minted.body?.token ?? ''),
      expiresAt: Number.isFinite(expires) ? expires : now + 50 * 60 * 1000,
    };

    return `Bearer ${installation.token}`;
  };

  return {
    /**
     * One authenticated request.
     *
     * @param {string} method - The HTTP method
     * @param {string} path - The path under the API's base URL
     * @param {{ body?: unknown, etag?: string | null, need?: string }}
     * [options] - Its body, an ETag and the permission it needs
     * @returns {Promise<ApiResponse>} The answer
     */
    async request(method, path, options = {}) {
      const auth = await authorization();
      const response = await call({ method, path, auth, ...options });

      return response;
    },
  };
};
