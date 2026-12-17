import { isVespiaryError } from '#core/errors.mjs';
import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';

import {
  EXPIRY_WARNING_MS,
  PROBE_TIMEOUT_MS,
  REQUIRED_PERMISSIONS,
} from './constants.mjs';
import {
  accountSecret,
  httpsToken,
  httpsUsername,
  parseOauthSecret,
} from './credentials.mjs';
import { resolveProject } from './grant.mjs';
import { apiBase, repoAccess, signingKeys, whoami } from './hosts.mjs';
import { gpgFingerprints, keyTools, sshKeyBody } from './keys.mjs';
import { appInfo, installationFor } from './minting.mjs';
import { prepareTransport } from './transport.mjs';

/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   CheckStatus,
 *   GitAccountRecord,
 *   GitCheck,
 *   GitProfileRecord,
 *   HostDeps,
 *   RepoRef,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} CheckDeps
 * @property {Pick<Services, 'git' | 'secrets' | 'projects'>} services - The
 * accounts, profiles and projects
 * @property {HostDeps} host - fetch, the clock and binaries
 * @property {string} home - VESPIARY_HOME, for key files during a probe
 */

/**
 * The message of an error, for a check's detail.
 *
 * @param {unknown} error - What was thrown
 * @returns {string} Its message
 */
const messageOf = error =>
  error instanceof Error ? error.message : String(error);

/**
 * The repositories of the projects an account serves, by mapping or as its
 * host's default.
 *
 * @param {CheckDeps} deps - Services
 * @param {GitAccountRecord} account - The account
 * @returns {Promise<{ repos: RepoRef[], tools: boolean }>} The repositories
 * and whether any of them gives jobs gh/glab
 */
const servedRepos = async (deps, account) => {
  const projects = await deps.services.projects.list();
  /** @type {RepoRef[]} */
  const repos = [];
  let tools = false;
  for (const project of projects) {
    const resolution = await resolveProject(deps.services, project);
    if (resolution.account?.id === account.id && resolution.repo) {
      repos.push(resolution.repo);
      tools ||= resolution.tools;
    }
  }

  return { repos, tools };
};

/**
 * Probes a repository with git itself, for hosts without an API and SSH keys.
 *
 * @param {CheckDeps} deps - The home and binaries
 * @param {GitAccountRecord} account - The account
 * @param {RepoRef} repo - The repository
 * @returns {Promise<{ ok: boolean, detail: string }>} Whether git could list
 * its refs
 */
const lsRemote = async (deps, account, repo) => {
  const secret = await accountSecret(deps.services, account);
  const transport =
    account.method === 'ssh'
      ? /** @type {const} */ ({
          kind: 'ssh',
          host: repo.host,
          privateKey: secret,
        })
      : /** @type {const} */ ({
          kind: 'https',
          host: repo.host,
          username: httpsUsername(account),
          password: secret,
          expiresAt: null,
        });
  const prepared = await prepareTransport(deps.home, transport);
  try {
    const url =
      account.method === 'ssh'
        ? `git@${repo.host}:${repo.path}.git`
        : `https://${repo.host}/${repo.path}.git`;
    const result = await runCommand(
      deps.host.git ?? 'git',
      ['ls-remote', '--heads', '--', url],
      {
        env: {
          ...minimalEnv(process.env),
          GIT_TERMINAL_PROMPT: '0',
          ...prepared.env,
        },
        timeoutMs: PROBE_TIMEOUT_MS,
      }
    );

    return result.code === 0
      ? { ok: true, detail: 'git can read it (push access is not probed)' }
      : { ok: false, detail: commandFailure(result).slice(0, 300) };
  } finally {
    await prepared.dispose();
  }
};

/**
 * The permissions a test lists as missing for a method and host.
 *
 * @param {GitAccountRecord} account - The account
 * @param {{ write: boolean, tools: boolean }} need - Whether pushing and
 * gh/glab are missing
 * @returns {string[]} The permissions to grant
 */
const missingFor = (account, need) => {
  /** @type {string} */
  let key = account.hostType;
  if (account.method === 'github-app') {
    key = 'github-app';
  } else if (account.hostType === 'github') {
    key = 'github-token';
  }

  const [write = [], tools = []] =
    REQUIRED_PERMISSIONS[
      /** @type {keyof typeof REQUIRED_PERMISSIONS} */ (key)
    ] ?? [];

  return [...(need.write ? write : []), ...(need.tools ? tools : [])];
};

/**
 * Tests a GitHub App: who it is, and that it is installed on each repository.
 *
 * @param {CheckDeps} deps - Services and host access
 * @param {GitAccountRecord} account - A `github-app` account
 * @param {RepoRef[]} repos - The repositories it serves
 * @returns {Promise<Omit<GitCheck, 'status' | 'at' | 'detail'>>} What was
 * found
 */
const testApp = async (deps, account, repos) => {
  const privateKey = await accountSecret(deps.services, account);
  const app = {
    apiUrl: /** @type {string} */ (apiBase(account)),
    appId: /** @type {string} */ (account.appId),
    privateKey,
  };
  const info = await appInfo(deps.host, app);
  /** @type {NonNullable<GitCheck['repos']>} */
  const results = [];
  for (const repo of repos) {
    try {
      await installationFor(deps.host, app, repo.path);
      results.push({ repo: repo.path, ok: true, detail: 'installed' });
    } catch (error) {
      results.push({ repo: repo.path, ok: false, detail: messageOf(error) });
    }
  }

  const granted = info.permissions;
  /** @type {string[]} */
  const missing = [];
  if (granted.contents !== 'write') {
    missing.push('Contents: read and write');
  }

  return {
    login: info.slug,
    scopes: Object.entries(granted).map(([name, level]) => `${name}:${level}`),
    missing,
    repos: results,
  };
};

/**
 * Tests a token: who it is, its scopes and expiry, and push access to each
 * repository.
 *
 * @param {CheckDeps} deps - Services and host access
 * @param {GitAccountRecord} account - A `token` or `oauth` account
 * @param {{ repos: RepoRef[], tools: boolean }} served - Its repositories
 * @returns {Promise<Omit<GitCheck, 'status' | 'at' | 'detail'> & { expiresAt: number | null }>}
 * What was found
 */
const testToken = async (deps, account, served) => {
  const { token } = await httpsToken(deps, account);
  const user = await whoami(deps.host, account, token);
  /** @type {NonNullable<GitCheck['repos']>} */
  const results = [];
  for (const repo of served.repos) {
    const access = await repoAccess(deps.host, account, token, repo.path);
    results.push({ repo: repo.path, ...access });
  }

  const scopes = user.scopes;
  const lacksWrite =
    results.some(result => !result.ok) ||
    (account.hostType === 'github' &&
      scopes !== null &&
      scopes.length > 0 &&
      !scopes.includes('repo') &&
      !scopes.includes('public_repo')) ||
    (account.hostType === 'gitlab' &&
      scopes !== null &&
      !scopes.includes('write_repository') &&
      !scopes.includes('api'));
  const lacksTools =
    served.tools &&
    account.hostType === 'gitlab' &&
    scopes !== null &&
    !scopes.includes('api');

  return {
    login: user.login,
    scopes,
    missing: missingFor(account, { write: lacksWrite, tools: lacksTools }),
    repos: results,
    expiresAt: user.expiresAt ?? account.expiresAt,
  };
};

/**
 * @typedef {Omit<GitCheck, 'status' | 'at' | 'detail'> & { expiresAt?: number | null }} Found
 */

/**
 * Asks the host (or git) what an account can do, by method.
 *
 * @param {CheckDeps} deps - Services and host access
 * @param {GitAccountRecord} account - The account
 * @param {{ repos: RepoRef[], tools: boolean }} served - Its repositories
 * @returns {Promise<Found>} What was found
 */
const probeAccount = async (deps, account, served) => {
  if (account.method === 'github-app') {
    const found = await testApp(deps, account, served.repos);

    return found;
  }

  if (account.method !== 'ssh' && account.hostType !== 'generic') {
    const found = await testToken(deps, account, served);

    return found;
  }

  /** @type {NonNullable<GitCheck['repos']>} */
  const repos = [];
  for (const repo of served.repos) {
    const probe = await lsRemote(deps, account, repo);
    repos.push({ repo: repo.path, ...probe });
  }

  return { login: account.username, scopes: null, missing: [], repos };
};

/**
 * The verdict and one-line detail of what a test found.
 *
 * @param {Found} found - What was found
 * @param {{ now: number, served: number }} context - The time and how many
 * repositories the account serves
 * @returns {GitCheck} The check
 */
const summarize = (found, { now, served }) => {
  const { expiresAt, ...rest } = found;
  const failed = (found.repos ?? []).filter(repo => !repo.ok).length;
  const missing = found.missing ?? [];
  const expiring = typeof expiresAt === 'number';
  /** @type {CheckStatus} */
  let status = 'ok';
  if (failed > 0 || missing.length > 0) {
    status = 'fail';
  } else if (
    (expiring && expiresAt - now < EXPIRY_WARNING_MS) ||
    served === 0
  ) {
    status = 'warn';
  }

  const parts = [
    found.login ? `as ${found.login}` : null,
    served === 0
      ? 'no repository uses it yet'
      : `${served - failed}/${served} repositories reachable`,
    missing.length > 0 ? `missing: ${missing.join('; ')}` : null,
    expiring
      ? `expires ${new Date(expiresAt).toISOString().slice(0, 10)}`
      : null,
  ];

  return { status, at: now, detail: parts.filter(Boolean).join(', '), ...rest };
};

/**
 * Tests an account against its host and stores the result: who the
 * credential is, its scopes and expiry, access to each repository it serves,
 * and the permissions it lacks.
 *
 * @param {CheckDeps} deps - Services and host access
 * @param {string} idOrLabel - The account
 * @returns {Promise<GitCheck>} The result
 */
export const testAccount = async (deps, idOrLabel) => {
  const account = await deps.services.git.getAccount(idOrLabel);
  const served = await servedRepos(deps, account);
  const now = deps.host.now();
  /** @type {GitCheck} */
  let check;
  /** @type {number | null | undefined} */
  let expiresAt;
  try {
    const found = await probeAccount(deps, account, served);
    ({ expiresAt } = found);
    check = summarize(found, { now, served: served.repos.length });
  } catch (error) {
    check = {
      status: 'fail',
      at: now,
      detail: messageOf(error),
      missing: isVespiaryError(error)
        ? missingFor(account, { write: true, tools: served.tools })
        : [],
    };
  }

  await deps.services.git.recordAccountCheck(
    account.id,
    expiresAt === undefined ? { check } : { check, expiresAt }
  );

  return check;
};

/**
 * The account a profile's key is looked up with: its own, else the default
 * of its first host.
 *
 * @param {CheckDeps} deps - Services
 * @param {GitProfileRecord} profile - The profile
 * @returns {Promise<GitAccountRecord | null>} The account
 */
const profileAccount = async (deps, profile) => {
  if (profile.accountId) {
    return deps.services.git.getAccount(profile.accountId);
  }

  for (const host of profile.hosts) {
    const account = await deps.services.git.defaultAccount(host);
    if (account) {
      return account;
    }
  }

  return null;
};

/**
 * Who an account is on its host, for listing their keys.
 *
 * @param {CheckDeps} deps - Services and host access
 * @param {GitAccountRecord} account - The account
 * @returns {Promise<{ login: string, userId: string | null } | null>} The
 * user, or null when the account is not a person (an App, a deploy key)
 */
const accountUser = async (deps, account) => {
  if (account.method === 'token' || account.method === 'oauth') {
    const secret = await accountSecret(deps.services, account);
    const token =
      account.method === 'oauth'
        ? parseOauthSecret(secret).accessToken
        : secret;
    const user = await whoami(deps.host, account, token);

    return { login: user.login, userId: user.userId };
  }

  const login = account.username ?? null;

  return login ? { login, userId: null } : null;
};

/**
 * Whether a profile's signing key is registered on its account, so commits
 * show as verified. GitHub and GitLab also need the commit email to be a
 * verified email of that account, which only the account itself can see.
 *
 * @param {CheckDeps} deps - Services and host access
 * @param {GitProfileRecord} profile - The profile
 * @returns {Promise<GitCheck>} The verdict
 */
const keyRegistered = async (deps, profile) => {
  const now = deps.host.now();
  const account = await profileAccount(deps, profile);
  if (!account || account.hostType === 'generic') {
    return {
      status: 'warn',
      at: now,
      detail:
        'no account on a known host to check the key against (set the profile account)',
    };
  }

  const user = await accountUser(deps, account);
  if (!user) {
    return {
      status: 'warn',
      at: now,
      detail: `account ${account.label} is not a user: set its username to the user whose key this is`,
    };
  }

  const keys = await signingKeys(deps.host, account, user);
  let found;
  if (profile.signing === 'gpg') {
    const keyId = (profile.keyId ?? '').toUpperCase();
    let ids = keys.gpg.keyIds;
    if (keys.gpg.armored.length > 0) {
      ids = await gpgFingerprints(keyTools(deps.host), keys.gpg.armored);
    }

    found = ids.some(id => id && (keyId === id || keyId.endsWith(id)));
  } else {
    const mine = sshKeyBody(profile.publicKey ?? '');
    found = keys.ssh.some(key => sshKeyBody(key) === mine);
  }

  const where = `${account.host} user ${user.login}`;

  return found
    ? {
        status: 'ok',
        at: now,
        login: user.login,
        detail: `key registered on ${where}; ${profile.userEmail} must be a verified email there`,
      }
    : {
        status: 'fail',
        at: now,
        login: user.login,
        detail: `key not registered as a signing key on ${where}: add the public key there`,
      };
};

/**
 * Checks a profile and stores the result: a signing key registered on the
 * account it names. (The email is checked when the profile is saved.)
 *
 * @param {CheckDeps} deps - Services and host access
 * @param {string} idOrName - The profile
 * @returns {Promise<GitCheck>} The result
 */
export const checkProfile = async (deps, idOrName) => {
  const profile = await deps.services.git.getProfile(idOrName);
  const now = deps.host.now();
  /** @type {GitCheck} */
  let check;
  if (profile.signing === 'none') {
    check = { status: 'ok', at: now, detail: 'commits are not signed' };
  } else {
    try {
      check = await keyRegistered(deps, profile);
    } catch (error) {
      check = { status: 'fail', at: now, detail: messageOf(error) };
    }
  }

  await deps.services.git.recordProfileCheck(profile.id, check);

  return check;
};
