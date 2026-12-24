import { unavailable } from '#core/errors.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';

import {
  cliLoginDir,
  exists,
  parseCliSecret,
  readCliToken,
} from './cli-login.mjs';
import { CLI_MARGIN_MS } from './constants.mjs';
import { checkedLogin, githubExpiry, requireApi, webBase } from './hosts.mjs';
import { hostRequest } from './http.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { GitAccountRecord, HostDeps } from './types.d.ts' */
/** @typedef {{ services: Pick<Services,'git'|'secrets'>, host: HostDeps }} Deps */
/** @typedef {ReturnType<typeof parseCliSecret>} Login */

const passes = new WeakSet();
const logins = createKeyedLocks();
export const CLI_REFRESH_MS = 30 * 60_000;

/**
 * @param {any} body - GitLab token info
 * @param {number} now - Start of verification
 * @returns {number} Deadline or zero for invalid responses
 */
const gitlabDeadline = (body, now) => {
  const seconds = body?.expires_in ?? body?.expires_in_seconds;
  if (
    !Number.isSafeInteger(body?.resource_owner_id) ||
    body.resource_owner_id <= 0 ||
    !Number.isSafeInteger(seconds) ||
    seconds <= 0
  ) {
    return 0;
  }
  return now + seconds * 1000;
};

/**
 * Check the actual token with its issuer. Bound sharing even for a gh
 * login with no advertised expiry.
 *
 * @param {HostDeps} host - Host access
 * @param {Pick<GitAccountRecord,'host'|'hostType'|'apiUrl'>} account - Issuer
 * @param {string} token - Current CLI credential
 * @returns {Promise<number>} Sharing deadline
 */
export const cliExpiry = async (host, account, token) => {
  const github = account.hostType === 'github';
  const url = github
    ? `${requireApi(account)}/user`
    : `${webBase(account)}/oauth/token/info`;
  const now = host.now();
  try {
    const response = await hostRequest(host.fetch, url, {
      token,
      verifyEndpoint: true,
    });
    const header = response.headers.get(
      'github-authentication-token-expiration'
    );
    let expiry;
    if (github) {
      checkedLogin(response.body?.login, token, 'github');
      expiry =
        header !== null
          ? (githubExpiry(header) ?? 0)
          : now + 2 * CLI_REFRESH_MS;
    } else {
      expiry = gitlabDeadline(response.body, now);
    }
    if (
      response.status === 200 &&
      expiry &&
      Number.isSafeInteger(expiry) &&
      expiry > host.now() + CLI_MARGIN_MS
    ) {
      return expiry;
    }
  } catch {
    // Host errors may echo credentials.
  }
  throw unavailable(
    'cannot verify the CLI token or its expiry, try signing in again'
  );
};

/**
 * Explain a missed refresh without exposing any command output.
 *
 * @param {Login} login - Encrypted record after decryption
 * @param {number} now - Current time
 * @returns {string | null} The problem, if any
 */
const refreshProblem = (login, now) => {
  if (!login.owner || login.refreshedAt === undefined || !login.expiresAt) {
    return 'the login has no recorded owner or expiry, refresh on the original node or sign in again';
  }
  if (now - login.refreshedAt > CLI_REFRESH_MS + 5 * 60_000) {
    return `the account's login lives on ${login.owner}, which hasn't refreshed it since ${new Date(login.refreshedAt).toISOString()}`;
  }
  if (now + CLI_MARGIN_MS >= login.expiresAt) {
    return `the login on ${login.owner} is expired or expiring soon despite a recent refresh, sign in again`;
  }
  if (login.failed) {
    return `${login.cli} could not refresh the login on ${login.owner}, check the CLI or sign in again`;
  }
  return null;
};

/**
 * Older accounts can only be claimed by the member with their random directory.
 *
 * @param {HostDeps} host - Local node
 * @param {Login} login - Login metadata
 * @returns {Promise<boolean>} Whether this node owns the login
 */
const owns = async (host, login) => {
  if (login.owner) {
    return login.owner === (host.nodeId ?? (host.home ? 'local' : undefined));
  }
  return host.home ? exists(cliLoginDir(host.home, login.dir)) : false;
};

/**
 * Reject legacy snapshots without a verified deadline and expired snapshots.
 *
 * @param {Login} login - Shared credential
 * @param {number} now - Local time
 * @returns {{token:string, expiresAt:number, minted:false, refreshDetail:string}} Valid credential
 */
const sharedToken = (login, now) => {
  if (
    !login.owner ||
    login.refreshedAt === undefined ||
    !login.expiresAt ||
    login.expiresAt <= now + CLI_MARGIN_MS
  ) {
    throw unavailable(refreshProblem(login, now) ?? 'login expired');
  }
  return {
    refreshDetail: `login lives on ${login.owner}, last refreshed ${new Date(login.refreshedAt).toISOString()}`,
    token: login.accessToken,
    expiresAt: login.expiresAt,
    minted: false,
  };
};

/**
 * A check or listing may span multiple requests. Check the login directory
 * again at each dispatch, including after a slow CLI command.
 *
 * @param {Deps} deps - Services and node
 * @param {GitAccountRecord} account - Validated destination
 * @param {string} dir - Random login generation
 * @returns {{apiHost:HostDeps, checkCurrent:()=>Promise<void>}} Guarded access
 */
const guardedAccess = ({ services, host }, account, dir) => {
  /** Reject superseded credentials before sending authorization. */
  const checkCurrent = async () => {
    const current = await services.git.secretSnapshot(account);
    if (parseCliSecret(current).dir !== dir) {
      throw unavailable('the git login changed, retry');
    }
  };
  /** @type {HostDeps['fetch']} */
  const fetch = async (url, init) => {
    await checkCurrent();
    return host.fetch(url, { ...init, redirect: 'error' });
  };
  return { apiHost: { ...host, fetch }, checkCurrent };
};

/**
 * Read the CLI on the owner, or a time-limited snapshot on a peer.
 *
 * @param {Deps} deps - Services and node
 * @param {GitAccountRecord} account - CLI account
 * @returns {Promise<{token:string, expiresAt:number, minted:false, refreshDetail:string, apiHost:HostDeps,checkCurrent:()=>Promise<void>}>} Transport credential
 */
export const cliAccountToken = ({ services, host }, account) =>
  logins.run(account.id, async () => {
    const value = await services.git.secretSnapshot(account);
    const login = parseCliSecret(value);
    const access = guardedAccess({ services, host }, account, login.dir);
    const local = await owns(host, login);
    if (!local) {
      return { ...sharedToken(login, host.now()), ...access };
    }

    const owner = host.nodeId ?? 'local';
    if (!host.home) {
      throw unavailable('missing login directory');
    }
    await access.checkCurrent();
    let token;
    let expiresAt;
    try {
      token = await readCliToken({
        cli: login.cli,
        dir: cliLoginDir(host.home, login.dir),
        host: account.host,
        bin: host[login.cli],
      });
      expiresAt = await cliExpiry(access.apiHost, account, token);
    } catch {
      const failed = { ...login, owner, failed: true };
      await services.git.refreshCliSecret(account, value, {
        next: JSON.stringify(failed),
        expiresAt: login.expiresAt ?? null,
      });
      const last =
        login.refreshedAt === undefined
          ? 'no recorded refresh'
          : `last refreshed ${new Date(login.refreshedAt).toISOString()}`;
      throw unavailable(
        `${login.cli} could not refresh the login on ${owner}, ${last}, check the CLI or sign in again`
      );
    }

    const refreshed = {
      ...login,
      owner,
      accessToken: token,
      expiresAt,
      refreshedAt: host.now(),
      failed: false,
    };
    const next = JSON.stringify(refreshed);
    await services.git.refreshCliSecret(account, value, { next, expiresAt });
    return { ...sharedToken(refreshed, host.now()), ...access };
  });

/**
 * Refresh each local login independently so one broken login cannot block others.
 *
 * @param {Deps} deps - Services and node
 * @returns {Promise<void>}
 */
export const refreshCliAccounts = async deps => {
  if (passes.has(deps.services.git)) {
    return;
  }
  passes.add(deps.services.git);
  try {
    const list = await deps.services.git.listAllAccounts();
    const accounts = list.values();
    /** Share one iterator across at most four workers. */
    const worker = async () => {
      for (const account of accounts) {
        if (account.method !== 'cli') {
          continue;
        }
        try {
          await cliAccountToken(deps, account);
        } catch {
          // Doctor reports the failed refresh or missing heartbeat.
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
  } finally {
    passes.delete(deps.services.git);
  }
};

/**
 * Read refresh health without contacting the provider.
 *
 * @param {Pick<Services,'secrets'>} services - Secrets
 * @param {GitAccountRecord} account - CLI account
 * @param {number} now - Current time
 * @returns {Promise<string|null>} Warning, if any
 */
export const cliHealth = async (services, account, now) => {
  try {
    const value = await services.secrets.resolve(account.secretRef);
    return refreshProblem(parseCliSecret(String(value)), now);
  } catch {
    return 'cannot read the CLI login, check the master key';
  }
};
