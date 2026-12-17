import { createPrivateKey, sign } from 'node:crypto';

import { DAY_MS } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';

import {
  APP_JWT_BACKDATE_SEC,
  APP_JWT_TTL_SEC,
  GITLAB_TOOLS_SCOPES,
} from './constants.mjs';
import { ownerRepo } from './hosts.mjs';
import { expectOk, hostRequest } from './http.mjs';

/** @import { HostDeps } from './types.d.ts' */

/**
 * @typedef {object} AppKey
 * @property {string} apiUrl - The GitHub API base
 * @property {string} appId - The App's id (or client id)
 * @property {string} privateKey - Its PEM private key
 */

/** Days ahead of a project token's `expires_at` date. */
const PROJECT_TOKEN_DAYS = 2;

/** GitLab's Developer access level, the lowest that opens merge requests. */
const GITLAB_DEVELOPER = 30;

/**
 * Base64url of a buffer or string.
 *
 * @param {Buffer | string} value - The bytes
 * @returns {string} The encoding
 */
const base64url = value => Buffer.from(value).toString('base64url');

/**
 * A GitHub App's JWT (RS256), valid for nine minutes and backdated a minute
 * for clock skew, as GitHub asks.
 *
 * @param {string} appId - The App's id (or client id)
 * @param {string} privateKey - The App's PEM private key
 * @param {number} now - The time in ms
 * @returns {string} The JWT
 */
export const appJwt = (appId, privateKey, now) => {
  const iat = Math.floor(now / 1000) - APP_JWT_BACKDATE_SEC;
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({ iat, exp: iat + APP_JWT_TTL_SEC, iss: appId })
  );
  let key;
  try {
    key = createPrivateKey(privateKey);
  } catch (error) {
    throw invalid(
      'the GitHub App private key is not a PEM key',
      undefined,
      error
    );
  }

  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), key);

  return `${header}.${payload}.${base64url(signature)}`;
};

/**
 * The installation of a GitHub App on a repository.
 *
 * @param {HostDeps} deps - fetch and the clock
 * @param {AppKey} app - The App
 * @param {string} path - `owner/repo`
 * @returns {Promise<number>} The installation id
 */
export const installationFor = async (deps, app, path) => {
  const [owner, repo] = ownerRepo(path);
  const jwt = appJwt(app.appId, app.privateKey, deps.now());
  const response = await hostRequest(
    deps.fetch,
    `${app.apiUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
    { token: jwt }
  );
  expectOk(
    response,
    `find the App's installation on ${path} (install the App there)`
  );

  return Number(response.body?.id);
};

/**
 * Mints a one-hour installation token for one repository and only the
 * permissions asked for.
 *
 * @param {HostDeps} deps - fetch and the clock
 * @param {AppKey} app - The App
 * @param {{ path: string, permissions: Record<string, string> }} request - The
 * repository and the permissions
 * @returns {Promise<{ token: string, expiresAt: number | null }>} The token
 */
export const mintInstallationToken = async (deps, app, request) => {
  const installation = await installationFor(deps, app, request.path);
  const [, repo] = ownerRepo(request.path);
  const jwt = appJwt(app.appId, app.privateKey, deps.now());
  const response = await hostRequest(
    deps.fetch,
    `${app.apiUrl}/app/installations/${installation}/access_tokens`,
    {
      method: 'POST',
      token: jwt,
      body: { repositories: [repo], permissions: request.permissions },
    }
  );
  expectOk(response, 'mint an installation token');
  const expires = response.body?.expires_at;

  return {
    token: String(response.body?.token ?? ''),
    expiresAt: expires ? Date.parse(expires) : null,
  };
};

/**
 * Who a GitHub App is, from its JWT.
 *
 * @param {HostDeps} deps - fetch and the clock
 * @param {AppKey} app - The App
 * @returns {Promise<{ slug: string, permissions: Record<string, string> }>}
 * Its slug and the permissions it was granted
 */
export const appInfo = async (deps, app) => {
  const jwt = appJwt(app.appId, app.privateKey, deps.now());
  const response = await hostRequest(deps.fetch, `${app.apiUrl}/app`, {
    token: jwt,
  });
  expectOk(response, 'GET /app');

  return {
    slug: String(response.body?.slug ?? app.appId),
    permissions: response.body?.permissions ?? {},
  };
};

/**
 * Revokes an installation token before it expires; one already gone is
 * fine.
 *
 * @param {HostDeps} deps - fetch
 * @param {string} apiUrl - The API base
 * @param {string} token - The installation token
 * @returns {Promise<void>}
 */
export const revokeInstallationToken = async (deps, apiUrl, token) => {
  const response = await hostRequest(
    deps.fetch,
    `${apiUrl}/installation/token`,
    { method: 'DELETE', token }
  );
  if (response.status !== 204 && response.status !== 401) {
    expectOk(response, 'revoke the installation token');
  }
};

/**
 * Creates a GitLab project access token for one job's glab: `api` only,
 * Developer, expiring between one and two days from now. GitLab ends a token
 * at 00:00 UTC on its `expires_at` date, so tomorrow's date would leave a
 * token minted just before midnight only minutes; the job's end revokes it
 * anyway.
 *
 * @param {HostDeps} deps - fetch and the clock
 * @param {{ apiUrl: string, token: string, path: string, name: string }}
 * request - The API, a Maintainer's token with `api`, the project and the
 * token's name
 * @returns {Promise<{ token: string, id: number, expiresAt: number }>} The new
 * token
 */
export const mintProjectToken = async (deps, request) => {
  const expires = new Date(deps.now() + PROJECT_TOKEN_DAYS * DAY_MS)
    .toISOString()
    .slice(0, 10);
  const response = await hostRequest(
    deps.fetch,
    `${request.apiUrl}/projects/${encodeURIComponent(request.path)}/access_tokens`,
    {
      method: 'POST',
      token: request.token,
      body: {
        name: request.name,
        scopes: [...GITLAB_TOOLS_SCOPES],
        access_level: GITLAB_DEVELOPER,
        expires_at: expires,
      },
    }
  );
  expectOk(
    response,
    'create a project access token (needs Maintainer, scope api, and on gitlab.com Premium or Ultimate)'
  );

  return {
    token: String(response.body?.token ?? ''),
    id: Number(response.body?.id),
    expiresAt: Date.parse(`${expires}T00:00:00Z`),
  };
};

/**
 * Revokes a GitLab project access token; one already gone is fine.
 *
 * @param {HostDeps} deps - fetch
 * @param {{ apiUrl: string, token: string, path: string, id: number }}
 * request - The API, the token that created it, the project and its id
 * @returns {Promise<void>}
 */
export const revokeProjectToken = async (deps, request) => {
  const response = await hostRequest(
    deps.fetch,
    `${request.apiUrl}/projects/${encodeURIComponent(request.path)}/access_tokens/${request.id}`,
    { method: 'DELETE', token: request.token }
  );
  if (response.status !== 204 && response.status !== 404) {
    expectOk(response, 'revoke the project access token');
  }
};
