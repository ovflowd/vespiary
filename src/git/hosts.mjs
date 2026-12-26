import { hash } from 'node:crypto';

import { invalid } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';

import {
  KNOWN_HOSTS,
  GITHUB_LOGIN,
  HOST_LOGIN,
  HOST_IDENTIFIER,
  HOST_SCOPE,
} from './constants.mjs';
import { expectOk, hostError, hostRequest } from './http.mjs';

/** @import { DeviceStart } from './device.mjs' */
/** @import { GitAccount, HostResponse, HostDeps, HostType, RepoRef } from './types.d.ts' */

/**
 * @typedef {object} Whoami
 * @property {string} login - The user (or the App's slug)
 * @property {string | null} userId - The numeric id, for GitLab key listings
 * @property {string[] | null} scopes - The token's scopes, when the host says
 * @property {number | null} expiresAt - When the token expires, when it says
 */

/** Identify even default installations without exposing the configured address.
 * @param {string} api - Normalized API base
 * @returns {string}
 * A stable identifier suitable for logs without exposing the endpoint.
 */
export const apiIdentity = api => hash('sha256', api, 'hex');

/**
 * The API base of an account's host.
 *
 * @param {Pick<GitAccount, 'host' | 'hostType' | 'apiUrl'>} account - The
 * account
 * @returns {string | null} The base URL without a trailing slash, or null for
 * a generic host
 */
export const apiBase = account => {
  if (account.apiUrl) {
    return account.apiUrl.replace(/\/+$/, '');
  }

  const known =
    KNOWN_HOSTS[/** @type {keyof typeof KNOWN_HOSTS} */ (account.host)];
  if (known && known.type === account.hostType) {
    return known.apiUrl;
  }

  /** @type {Record<HostType, string | null>} */
  const paths = {
    github: `https://${account.host}/api/v3`,
    gitlab: `https://${account.host}/api/v4`,
    gitea: `https://${account.host}/api/v1`,
    generic: null,
  };

  return paths[account.hostType];
};

/**
 * The API base, or an error for a host without one.
 *
 * @param {Pick<GitAccount, 'host' | 'hostType' | 'apiUrl'>} account - The
 * account
 * @returns {string} The base URL
 */
export const requireApi = account => {
  const base = apiBase(account);
  if (!base) {
    throw invalid(`${account.host} has no API Vespiary knows`);
  }

  return base;
};

/**
 * A managed installation's base, or the prefix of a conventional legacy API.
 * @param {Pick<GitAccount,'host'|'hostType'|'apiUrl'|'connection'>} account - Account
 * @returns {string} Installation URL
 */
export const installationBase = account => {
  const api = apiBase(account);
  const suffix = {
    github: '/api/v3',
    gitlab: '/api/v4',
    gitea: '/api/v1',
    generic: '',
  }[account.hostType];
  const base =
    suffix && api?.endsWith(suffix)
      ? URL.parse(api.slice(0, -suffix.length))
      : null;

  return (
    account.connection?.baseUrl ??
    (base?.host === account.host ? base.href : `https://${account.host}`)
  );
};

/** @typedef {Pick<RepoRef,'host'|'path'> & Partial<Pick<RepoRef,'transport'>>} RepositoryTarget */

/**
 * @param {string} host - Host of the account supplying credentials
 * @param {RepositoryTarget} repo - Target remote
 * @param {GitAccount["method"]} [method] - Only SSH keys may use alternate SSH endpoints
 * @returns {boolean} Whether the credential belongs to the target host
 */
export const matchesAccountHost = (host, repo, method) => {
  if (host === repo.host) {
    return true;
  }
  if (method !== 'ssh' || repo.transport !== 'ssh') {
    return false;
  }
  const bare = repo.host.replace(/:\d+$/, '');
  // GitHub serves SSH over port 443 at ssh.github.com.
  return host === bare || (host === 'github.com' && bare === 'ssh.github.com');
};

/**
 * Reads an installation URL. An account can name a host that is no address,
 * such as `10.0.0.256`.
 * @param {string} base - Installation URL
 * @returns {{host:string,prefix:string}|null} The host and the folder it serves, or null for no address
 */
const installationOf = base => {
  try {
    const { host, pathname } = new URL(base);
    const prefix = decodeURIComponent(pathname).replaceAll(/^\/+|\/+$/g, '');

    return { host, prefix };
  } catch {
    return null;
  }
};

/**
 * Resolve a repository against the installation before accessing its credential.
 * @param {string} base - Installation URL
 * @param {RepositoryTarget} repo - Remote
 * @param {GitAccount["method"]} [method] - Credential method, defaulting to strict host matching
 * @returns {string|null} Provider-relative repository path
 */
export const relativeRepository = (base, repo, method) => {
  const installation = installationOf(base);
  if (!installation) {
    return null;
  }
  const { host, prefix } = installation;
  if (
    !matchesAccountHost(host, repo, method) ||
    (prefix &&
      (!repo.path.startsWith(`${prefix}/`) ||
        repo.path
          .split('/')
          .some(part => !part || part === '.' || part === '..') ||
        /[\\%]/.test(repo.path)))
  ) {
    return null;
  }
  return prefix ? repo.path.slice(prefix.length + 1) : repo.path;
};

/**
 * Check the destination and strip its installation prefix.
 * @param {string} base - Installation URL
 * @param {RepositoryTarget} repo - Remote
 * @param {GitAccount["method"]} [method] - Credential method, defaulting to strict host matching
 * @returns {string} Provider-relative repository path
 */
export const installationRepository = (base, repo, method) => {
  const path = relativeRepository(base, repo, method);
  if (!path) {
    throw invalid(
      'The project remote is outside the configured git host installation'
    );
  }
  return path;
};

/**
 * The web base of an account's host, where OAuth endpoints live.
 *
 * @param {Pick<GitAccount, 'host'> & { connection?: {baseUrl:string} }} account - The account
 * @returns {string} `https://<host>`
 */
export const webBase = account =>
  account.connection?.baseUrl ?? `https://${account.host}`;

/**
 * The Authorization header a host takes a token in.
 *
 * @param {Pick<GitAccount, 'hostType'> & Partial<Pick<GitAccount, 'method'>>} account - The account
 * @param {string} token - The token
 * @returns {string} The header value
 */
export const authHeader = (account, token) =>
  account.hostType === 'gitea' && account.method !== 'oauth'
    ? `token ${token}`
    : `Bearer ${token}`;

/**
 * Splits a repository path into its owner and name.
 *
 * @param {string} path - `owner/repo`
 * @returns {[string, string]} The owner and the repository
 */
export const ownerRepo = path => {
  const [owner = '', repo = ''] = path.split('/');
  if (!owner || !repo) {
    throw invalid(`${path} is not an owner/repo path`);
  }

  return [owner, repo];
};

/**
 * Parses GitHub's `github-authentication-token-expiration` header
 * (`2026-12-31 08:00:00 UTC`).
 *
 * @param {string | null} header - The header
 * @returns {number | null} The time in ms, or null
 */
export const githubExpiry = header => {
  if (
    !header ||
    !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?: UTC|Z)$/u.test(
      header
    )
  ) {
    return null;
  }

  const parsed = Date.parse(header.replace(' UTC', 'Z').replace(' ', 'T'));

  return Number.isNaN(parsed) ? null : parsed;
};

/**
 * Validate host identity before using it as a username or proof of login.
 * @param {unknown} name - Host login
 * @param {string} token - Credential to exclude
 * @param {HostType} type - Host family
 * @returns {string} Valid login
 */
export const checkedLogin = (name, token, type) => {
  const pattern = type === 'github' ? GITHUB_LOGIN : HOST_LOGIN;
  if (
    typeof name !== 'string' ||
    !pattern.test(name) ||
    name.includes(token) ||
    scrubText(name, Infinity, token) !== name
  ) {
    throw invalid('invalid host identity');
  }
  return name;
};

/**
 * Accepts only bounded host identifiers that do not echo a credential.
 *
 * @param {unknown} value - A login, slug or scope
 * @param {string} token - The submitted credential
 * @returns {string} The identifier or a fixed placeholder
 */
export const hostIdentifier = (value, token) =>
  typeof value === 'string' &&
  HOST_IDENTIFIER.test(value) &&
  scrubText(value, Infinity, token) === value
    ? value
    : '[redacted]';

/**
 * @param {unknown} values - Scopes reported by the host
 * @param {string} token - The submitted credential
 * @returns {string[] | null} The validated scopes
 */
const hostScopes = (values, token) => {
  if (values === null || values === undefined) {
    return null;
  }
  if (!Array.isArray(values)) {
    throw invalid('invalid host scopes');
  }
  return values.map(value => {
    if (
      typeof value !== 'string' ||
      !HOST_SCOPE.test(value) ||
      value.includes(token)
    ) {
      return '[redacted]';
    }

    return hostIdentifier(value, token);
  });
};

/**
 * @param {unknown} id - The host's numeric user id
 * @param {string} token - The submitted credential
 * @returns {string | null} A safe id
 */
const userId = (id, token) =>
  typeof id === 'number' &&
  Number.isSafeInteger(id) &&
  id > 0 &&
  !String(id).includes(token)
    ? String(id)
    : null;

/**
 * The scopes and expiry of a GitLab token. An OAuth token is described by
 * the host's `/oauth/token/info`, not by `/personal_access_tokens/self`,
 * which answers for personal, group and project access tokens only. An OAuth
 * token's expiry stays the one its sign-in recorded.
 *
 * @param {HostDeps} deps - fetch
 * @param {GitAccount} account - The account
 * @param {string} token - The token
 * @returns {Promise<Pick<Whoami, 'scopes' | 'expiresAt'>>} What the host
 * says, null where it says nothing
 */
const gitlabTokenInfo = async (deps, account, token) => {
  if (account.method === 'oauth' || account.method === 'cli') {
    const info = await hostRequest(
      deps.fetch,
      `${webBase(account)}/oauth/token/info`,
      { token }
    );
    const raw = info.status === 200 ? info.body?.scope : null;
    const scopes =
      typeof raw === 'string' ? raw.split(/[\s,]+/).filter(Boolean) : raw;

    return { scopes: hostScopes(scopes, token), expiresAt: null };
  }

  const self = await hostRequest(
    deps.fetch,
    `${requireApi(account)}/personal_access_tokens/self`,
    { token }
  );
  const known = self.status === 200;
  const expires = known ? self.body?.expires_at : null;

  const expiry =
    typeof expires === 'string' &&
    /^\d{4}-\d\d-\d\d$/.test(expires) &&
    !expires.includes(token)
      ? Date.parse(`${expires}T00:00:00Z`)
      : Number.NaN;

  return {
    scopes: known ? hostScopes(self.body?.scopes, token) : null,
    expiresAt: Number.isFinite(expiry) ? expiry : null,
  };
};

/**
 * Who a GitLab token belongs to, with its scopes and expiry.
 *
 * @param {HostDeps} deps - fetch
 * @param {GitAccount} account - The account
 * @param {string} token - The token
 * @returns {Promise<Whoami>} The user
 */
const gitlabWhoami = async (deps, account, token) => {
  const user = await hostRequest(deps.fetch, `${requireApi(account)}/user`, {
    token,
  });
  expectOk(user, 'GET /user');
  const info = await gitlabTokenInfo(deps, account, token);

  return {
    login: checkedLogin(user.body?.username, token, account.hostType),
    userId: userId(user.body?.id, token),
    ...info,
  };
};

/**
 * Who a token belongs to, its scopes and expiry.
 *
 * @param {HostDeps} deps - fetch and the clock
 * @param {GitAccount} account - The account
 * @param {string} token - An API token
 * @returns {Promise<Whoami>} The user
 */
export const whoami = async (deps, account, token) => {
  const base = requireApi(account);
  if (account.hostType === 'gitlab') {
    const user = await gitlabWhoami(deps, account, token);

    return user;
  }

  const user = await hostRequest(deps.fetch, `${base}/user`, {
    auth: authHeader(account, token),
  });
  expectOk(user, 'GET /user');
  const scopes = user.headers.get('x-oauth-scopes');

  return {
    login: checkedLogin(user.body?.login, token, account.hostType),
    userId: userId(user.body?.id, token),
    scopes:
      scopes === null
        ? null
        : hostScopes(
            scrubText(scopes, Infinity, token)
              .split(',')
              .map(scope => scope.trim())
              .filter(Boolean),
            token
          ),
    expiresAt: githubExpiry(
      user.headers.get('github-authentication-token-expiration')
    ),
  };
};

/** Describe a failed access probe without interpreting provider permissions.
 * @param {HostResponse} response - Non-200 host reply
 * @returns {{ ok: boolean; detail: string; }}
 * An access probe result with the status or sanitized host diagnostic.
 */
const failedAccess = response => ({
  ok: false,
  detail:
    response.status >= 400 ? hostError(response) : `HTTP ${response.status}`,
});

/**
 * Whether a GitLab token can push to a project: Developer (30) or higher.
 *
 * @param {HostDeps} deps - fetch
 * @param {string} base - The API base
 * @param {{ token: string, path: string }} request - The token and project
 * @returns {Promise<{ ok: boolean, detail: string }>} The answer
 */
const gitlabAccess = async (deps, base, { token, path }) => {
  const response = await hostRequest(
    deps.fetch,
    `${base}/projects/${encodeURIComponent(path)}`,
    { token }
  );
  if (response.status !== 200) {
    return failedAccess(response);
  }

  const permissions = response.body?.permissions ?? {};
  const levels = ['project_access', 'group_access'].map(
    key => permissions[key]?.access_level ?? 0
  );
  if (
    levels.some(
      level =>
        !Number.isInteger(level) ||
        level < 0 ||
        level > 60 ||
        String(level).includes(token)
    )
  ) {
    throw invalid('invalid access level');
  }
  const level = Math.max(...levels);

  return level >= 30
    ? { ok: true, detail: `access level ${level}` }
    : { ok: false, detail: `access level ${level}, needs Developer (30)` };
};

/**
 * Whether a token can push to a repository.
 *
 * @param {HostDeps} deps - fetch
 * @param {GitAccount} account - The account
 * @param {string} token - An API token
 * @param {string} path - The repository path
 * @returns {Promise<{ ok: boolean, detail: string }>} The answer
 */
export const repoAccess = async (deps, account, token, path) => {
  const base = apiBase(account);
  if (!base) {
    return { ok: false, detail: 'no API to ask' };
  }

  if (account.hostType === 'gitlab') {
    const access = await gitlabAccess(deps, base, { token, path });

    return access;
  }

  const [owner, repo] = ownerRepo(path);
  const response = await hostRequest(
    deps.fetch,
    `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    { auth: authHeader(account, token) }
  );
  if (response.status !== 200) {
    return failedAccess(response);
  }

  return response.body?.permissions?.push !== true
    ? { ok: false, detail: 'read only' }
    : { ok: true, detail: 'can push' };
};

/**
 * The device and token endpoints of a host (RFC 8628).
 *
 * @param {DeviceStart} input - The host
 * @returns {{ code: string, token: string }} The endpoints
 */
export const endpoints = input => {
  const base = webBase(input);

  if (input.hostType === 'github') {
    return {
      code: `${base}/login/device/code`,
      token: `${base}/login/oauth/access_token`,
    };
  }

  return {
    code: `${base}/oauth/authorize_device`,
    token: `${base}/oauth/token`,
  };
};
