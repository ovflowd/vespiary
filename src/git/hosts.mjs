import { invalid } from '#core/errors.mjs';

import { KNOWN_HOSTS } from './constants.mjs';
import { expectOk, hostError, hostRequest } from './http.mjs';

/** @import { GitAccount, HostDeps, HostType } from './types.d.ts' */

/**
 * @typedef {object} Whoami
 * @property {string} login - The user (or the App's slug)
 * @property {string | null} userId - The numeric id, for GitLab key listings
 * @property {string[] | null} scopes - The token's scopes, when the host says
 * @property {number | null} expiresAt - When the token expires, when it says
 */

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
 * The web base of an account's host, where OAuth endpoints live.
 *
 * @param {Pick<GitAccount, 'host'>} account - The account
 * @returns {string} `https://<host>`
 */
export const webBase = account => `https://${account.host}`;

/**
 * The Authorization header a host takes a token in.
 *
 * @param {Pick<GitAccount, 'hostType'>} account - The account
 * @param {string} token - The token
 * @returns {string} The header value
 */
const authHeader = (account, token) =>
  account.hostType === 'gitea' ? `token ${token}` : `Bearer ${token}`;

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
const githubExpiry = header => {
  if (!header) {
    return null;
  }

  const parsed = Date.parse(header.replace(' UTC', 'Z').replace(' ', 'T'));

  return Number.isNaN(parsed) ? null : parsed;
};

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
  if (account.method === 'oauth') {
    const info = await hostRequest(
      deps.fetch,
      `${webBase(account)}/oauth/token/info`,
      { token }
    );
    const scopes = info.status === 200 ? info.body?.scope : null;

    return { scopes: Array.isArray(scopes) ? scopes : null, expiresAt: null };
  }

  const self = await hostRequest(
    deps.fetch,
    `${requireApi(account)}/personal_access_tokens/self`,
    { token }
  );
  const known = self.status === 200;
  const expires = known ? self.body?.expires_at : null;

  return {
    scopes: known ? (self.body?.scopes ?? null) : null,
    expiresAt: expires ? Date.parse(`${expires}T00:00:00Z`) : null,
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
    login: String(user.body?.username ?? ''),
    userId: user.body?.id === undefined ? null : String(user.body.id),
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
    login: String(user.body?.login ?? ''),
    userId: user.body?.id === undefined ? null : String(user.body.id),
    scopes:
      scopes === null
        ? null
        : scopes
            .split(',')
            .map(scope => scope.trim())
            .filter(Boolean),
    expiresAt: githubExpiry(
      user.headers.get('github-authentication-token-expiration')
    ),
  };
};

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
    return { ok: false, detail: hostError(response) };
  }

  const permissions = response.body?.permissions ?? {};
  const level = Math.max(
    Number(permissions.project_access?.access_level ?? 0),
    Number(permissions.group_access?.access_level ?? 0)
  );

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
    return { ok: false, detail: hostError(response) };
  }

  // An installation token's repository carries no `permissions`: its mint
  // already asked for write.
  return response.body?.permissions?.push === false
    ? { ok: false, detail: 'read only' }
    : { ok: true, detail: 'can push' };
};

/**
 * The signing keys GitLab lists publicly for a user: SSH keys usable for
 * signing, and armored GPG keys.
 *
 * @param {HostDeps} deps - fetch
 * @param {string} base - The API base
 * @param {{ login: string, userId: string | null }} user - The user
 * @returns {Promise<{ ssh: string[], gpg: { keyIds: string[], armored: string[] } }>}
 * The keys
 */
const gitlabKeys = async (deps, base, user) => {
  const id = encodeURIComponent(user.userId ?? user.login);
  const keys = await hostRequest(deps.fetch, `${base}/users/${id}/keys`);
  expectOk(keys, 'list SSH keys');
  const gpg = await hostRequest(deps.fetch, `${base}/users/${id}/gpg_keys`);
  const armored =
    gpg.status === 200
      ? (gpg.body ?? []).map((/** @type {any} */ key) => String(key.key))
      : [];

  return {
    ssh: (keys.body ?? [])
      .filter((/** @type {any} */ key) => key.usage_type !== 'auth')
      .map((/** @type {any} */ key) => String(key.key)),
    gpg: { keyIds: [], armored },
  };
};

/**
 * The OpenPGP key ids in a GitHub or Gitea listing, subkeys included.
 *
 * @param {any[]} keys - The listed keys
 * @returns {string[]} The key ids, upper case
 */
const gpgKeyIds = keys =>
  keys
    .flatMap(key => [
      key.key_id,
      ...(key.subkeys ?? []).map((/** @type {any} */ sub) => sub.key_id),
    ])
    .map(id => String(id ?? '').toUpperCase())
    .filter(Boolean);

/**
 * The signing keys a host lists publicly for a user.
 *
 * @param {HostDeps} deps - fetch
 * @param {GitAccount} account - The account (its host and API)
 * @param {{ login: string, userId: string | null }} user - The user
 * @returns {Promise<{ ssh: string[], gpg: { keyIds: string[], armored: string[] } }>}
 * SSH signing key lines, OpenPGP key ids (GitHub, Gitea) and armored keys
 * (GitLab)
 */
export const signingKeys = async (deps, account, user) => {
  const base = requireApi(account);
  if (account.hostType === 'gitlab') {
    const keys = await gitlabKeys(deps, base, user);

    return keys;
  }

  const name = encodeURIComponent(user.login);
  const sshPath = account.hostType === 'github' ? 'ssh_signing_keys' : 'keys';
  const ssh = await hostRequest(deps.fetch, `${base}/users/${name}/${sshPath}`);
  expectOk(ssh, 'list SSH signing keys');
  const gpg = await hostRequest(deps.fetch, `${base}/users/${name}/gpg_keys`);
  expectOk(gpg, 'list GPG keys');

  return {
    ssh: (ssh.body ?? []).map((/** @type {any} */ key) => String(key.key)),
    gpg: { keyIds: gpgKeyIds(gpg.body ?? []), armored: [] },
  };
};
