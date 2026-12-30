import { createPrivateKey, sign, timingSafeEqual } from 'node:crypto';

import { DAY_MS } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';

import {
  APP_JWT_BACKDATE_SEC,
  APP_JWT_TTL_SEC,
  GITLAB_TOOLS_SCOPES,
} from './constants.mjs';
import { hostIdentifier, ownerRepo } from './hosts.mjs';
import { expectOk, HostHttpError, hostRequest } from './http.mjs';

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

/** GitHub explicitly refused the requested installation permissions. */
export class InstallationGrantDenied extends HostHttpError {}

/** @param {Awaited<ReturnType<typeof hostRequest>>} response - Token mint reply
 * @returns {boolean} Whether the installation lacks the requested grant */
function grantRefused(response) {
  const message = response.body?.message;
  return (
    response.status === 422 &&
    !response.headers.has('retry-after') &&
    response.headers.get('x-ratelimit-remaining') !== '0' &&
    typeof message === 'string' &&
    message.replace(/\.$/, '') ===
      'The permissions requested are not granted to this installation'
  );
}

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
  const header = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT' })
  ).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ iat, exp: iat + APP_JWT_TTL_SEC, iss: appId })
  ).toString('base64url');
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

  return `${header}.${payload}.${signature.toString('base64url')}`;
};

/**
 * @param {unknown} value - Provider token
 * @param {string} authorizer - Credential used to mint it
 * @returns {string} Independent job credential
 */
export const mintedToken = (value, authorizer) => {
  if (
    typeof value !== 'string' ||
    !/^[a-zA-Z0-9._~+/-]{7,4096}={0,2}$/u.test(value)
  ) {
    throw invalid('invalid minted token');
  }
  const candidate = Buffer.from(value);
  const original = Buffer.from(authorizer);
  if (
    candidate.length === original.length
      ? timingSafeEqual(candidate, original)
      : value.includes(authorizer)
  ) {
    throw invalid('invalid minted token');
  }
  return value;
};

/**
 * @param {number} id - Provider id
 * @returns {number} A usable resource id
 */
const resourceId = id => {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw invalid('invalid token resource id');
  }
  return id;
};

/**
 * The installation of a GitHub App on a repository.
 *
 * @param {HostDeps} deps - fetch and the clock
 * @param {AppKey} app - The App
 * @param {string} path - `owner/repo`
 * @returns {Promise<{id:number, workflows?:boolean}>} Installation and workflow access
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

  return {
    id: resourceId(response.body?.id),
    workflows: response.body?.permissions
      ? response.body.permissions.workflows === 'write'
      : undefined,
  };
};

/**
 * Mints a one-hour installation token for one repository and only the
 * permissions asked for.
 *
 * @param {HostDeps} deps - fetch and the clock
 * @param {AppKey} app - The App
 * @param {{ path: string, permissions: Record<string, string>, jobPush?:boolean }} request - The
 * repository and the permissions
 * @returns {Promise<{ token: string, workflows?:boolean, expiresAt: number | null }>} The token
 */
export const mintInstallationToken = async (deps, app, request) => {
  const installation = await installationFor(deps, app, request.path);
  const [, repo] = ownerRepo(request.path);
  const jwt = appJwt(app.appId, app.privateKey, deps.now());
  const response = await hostRequest(
    deps.fetch,
    `${app.apiUrl}/app/installations/${installation.id}/access_tokens`,
    {
      method: 'POST',
      token: jwt,
      body: {
        repositories: [repo],
        permissions:
          request.jobPush && installation.workflows
            ? { ...request.permissions, workflows: 'write' }
            : request.permissions,
      },
    }
  );
  if (grantRefused(response)) {
    throw new InstallationGrantDenied(response, 'mint an installation token');
  }
  expectOk(response, 'mint an installation token');
  const expires = response.body?.expires_at;
  const expiresAt =
    typeof expires === 'string' ? Date.parse(expires) : Number.NaN;
  if (
    expires !== undefined &&
    (!Number.isFinite(expiresAt) || expiresAt <= deps.now())
  ) {
    throw invalid('invalid installation token expiry');
  }

  return {
    ...(installation.workflows !== undefined && {
      workflows: installation.workflows,
    }),
    token: mintedToken(response.body?.token, jwt),
    expiresAt: expires === undefined ? null : expiresAt,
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

  const grants = response.body?.permissions;
  const permissions =
    grants && typeof grants === 'object' && !Array.isArray(grants)
      ? Object.fromEntries(
          Object.entries(grants)
            .slice(0, 256)
            .filter(
              ([name, level]) =>
                hostIdentifier(name, jwt) === name &&
                (level === 'read' || level === 'write' || level === 'admin')
            )
        )
      : {};
  return {
    slug: hostIdentifier(response.body?.slug ?? app.appId, jwt),
    permissions,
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
    token: mintedToken(response.body?.token, request.token),
    id: resourceId(response.body?.id),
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
