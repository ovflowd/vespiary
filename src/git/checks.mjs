import { isVespiaryError } from '#core/errors.mjs';
import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';
import { scrubError, scrubRecord, scrubText } from '#core/scrub.mjs';
import { shownGit } from '#executor/git-said.mjs';

import { CLI_SESSION_HINT, cliHealth } from './cli-tokens.mjs';
import {
  EXPIRY_WARNING_MS,
  PROBE_TIMEOUT_MS,
  REQUIRED_PERMISSIONS,
} from './constants.mjs';
import {
  accountSecret,
  httpsToken,
  signInExpiry,
  transportFor,
} from './credentials.mjs';
import { matchesAccountHost, resolveProject } from './grant.mjs';
import {
  apiBase,
  installationBase,
  installationRepository,
  repoAccess,
  whoami,
} from './hosts.mjs';
import { keyRegistered } from './key-check.mjs';
import { appInfo, installationFor } from './minting.mjs';
import { withPreparedTransport } from './transport.mjs';

/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   CheckStatus,
 *   GitAccountRecord,
 *   GitCheck,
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
 * The repositories of the projects an account serves, by mapping or as its
 * host's default.
 *
 * @param {CheckDeps} deps - Services
 * @param {GitAccountRecord} account - The account
 * @returns {Promise<RepoRef[]>} The repositories
 */
const servedRepos = async (deps, account) => {
  const projects = await deps.services.projects.list();
  /** @type {RepoRef[]} */
  const repos = [];
  for (const project of projects) {
    const resolution = await resolveProject(deps.services, project);
    if (
      resolution.account?.id === account.id &&
      resolution.repo &&
      matchesAccountHost(account.host, resolution.repo, account.method)
    ) {
      repos.push(resolution.repo);
    }
  }

  return repos;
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
  const { transport, checkCurrent } = await transportFor(deps, account, repo);
  const secret =
    transport.kind === 'ssh' ? transport.privateKey : transport.password;

  return withPreparedTransport(
    deps.home,
    { transport, checkCurrent },
    async prepared => {
      let url = `https://${repo.host}/${repo.path}.git`;
      if (account.method === 'ssh') {
        url = repo.host.includes(':')
          ? `ssh://git@${repo.host}/${repo.path}.git`
          : `git@${repo.host}:${repo.path}.git`;
      }
      const result = await runCommand(
        deps.host.git ?? 'git',
        ['ls-remote', '--heads', '--', url],
        {
          env: {
            ...minimalEnv(process.env),
            GIT_TERMINAL_PROMPT: '0',
            // The daemon can have been started in a repository jobs work in.
            GIT_DIR: '/dev/null',
            ...prepared.env,
          },
          timeoutMs: PROBE_TIMEOUT_MS,
        }
      );

      return result.code === 0
        ? { ok: true, detail: 'git can read it (push access is not probed)' }
        : {
            ok: false,
            detail: shownGit(
              scrubText(commandFailure(result), Infinity, secret),
              'fetch'
            ),
          };
    }
  );
};

/**
 * What an account needs to clone and push, for a test that found it missing.
 *
 * @param {Pick<GitAccountRecord, 'hostType' | 'method'>} account - The account
 * @returns {string[]} The permissions to grant
 */
export const requiredFor = account => {
  /** @type {string} */
  let key = account.hostType;
  if (account.method === 'github-app') {
    key = 'github-app';
  } else if (account.hostType === 'github') {
    key = 'github-token';
  }

  return [
    ...REQUIRED_PERMISSIONS[
      /** @type {keyof typeof REQUIRED_PERMISSIONS} */ (key)
    ],
  ];
};

/**
 * Whether the scopes of a token rule out a push. A host that names none says
 * nothing about it.
 *
 * @param {GitAccountRecord['hostType']} hostType - The host's type
 * @param {string[] | null} scopes - The scopes it names
 * @returns {boolean} True when they do
 */
export const lacksWriteScope = (hostType, scopes) =>
  (hostType === 'github' &&
    scopes !== null &&
    scopes.length > 0 &&
    !scopes.includes('repo') &&
    !scopes.includes('public_repo')) ||
  (hostType === 'gitlab' &&
    scopes !== null &&
    !scopes.includes('write_repository') &&
    !scopes.includes('api'));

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
      await installationFor(
        deps.host,
        app,
        installationRepository(installationBase(account), repo)
      );
      results.push({ repo: repo.path, ok: true, detail: 'installed' });
    } catch (error) {
      results.push({ repo: repo.path, ok: false, detail: scrubError(error) });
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
 * @param {string[] | null} scopes - Full validated grants
 * @returns {string[] | null} Bounded list for storage and display
 */
const scopeSummary = scopes => {
  // jobTools reads the saved check to decide whether glab can be enabled.
  let summary = scopes;
  if (scopes && scopes.length > 256) {
    summary = scopes.slice(0, 256);
    if (scopes.includes('api') && !summary.includes('api')) {
      summary[255] = 'api';
    }
    summary.push(`[${scopes.length - 256} more]`);
  }
  return summary;
};

/**
 * Tests a token: who it is, its scopes and expiry, and push access to each
 * repository.
 *
 * @param {CheckDeps} deps - Services and host access
 * @param {GitAccountRecord} account - A `token` or `oauth` account
 * @param {RepoRef[]} served - Its repositories
 * @returns {Promise<Omit<GitCheck, 'status' | 'at' | 'detail'> & { expiresAt: number | null }>}
 * What was found
 */
const testToken = async (deps, account, served) => {
  const { token, apiHost, expiresAt } = await httpsToken(deps, account);
  const user = await whoami(apiHost, account, token);
  /** @type {NonNullable<GitCheck['repos']>} */
  const results = [];
  for (const repo of served) {
    const access = await repoAccess(
      apiHost,
      account,
      token,
      installationRepository(installationBase(account), repo)
    );
    results.push({ repo: repo.path, ...access, canWrite: access.ok });
  }

  const scopes = user.scopes;
  const lacksWrite =
    results.some(result => !result.ok) ||
    lacksWriteScope(account.hostType, scopes);

  return {
    login: user.login,
    scopes,
    missing: lacksWrite ? requiredFor(account) : [],
    repos: results,
    expiresAt: user.expiresAt ?? expiresAt,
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
 * @param {RepoRef[]} served - Its repositories
 * @returns {Promise<Found>} What was found
 */
const probeAccount = async (deps, account, served) => {
  if (account.method === 'github-app') {
    const found = await testApp(deps, account, served);

    return found;
  }

  if (account.method !== 'ssh' && account.hostType !== 'generic') {
    const found = await testToken(deps, account, served);

    return found;
  }

  /** @type {NonNullable<GitCheck['repos']>} */
  const repos = [];
  for (const repo of served) {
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
  const invalidScopes = found.scopes?.includes('[redacted]');
  const expiring = typeof expiresAt === 'number';
  /** @type {CheckStatus} */
  let status = 'ok';
  if (failed > 0 || missing.length > 0 || invalidScopes) {
    status = 'fail';
  } else if (
    (expiring && expiresAt - now < EXPIRY_WARNING_MS) ||
    served === 0
  ) {
    status = 'warn';
  }

  const parts = [
    invalidScopes ? 'invalid host scopes' : null,
    found.login ? `as ${found.login}` : null,
    served === 0
      ? 'no repository uses it yet'
      : `${served - failed}/${served} repositories reachable`,
    missing.length > 0 ? `missing: ${missing.join('; ')}` : null,
    expiring
      ? `expires ${new Date(expiresAt).toISOString().slice(0, 10)}`
      : null,
  ];

  return {
    status,
    at: now,
    detail: scrubText(parts.filter(Boolean).join(', ')),
    ...rest,
  };
};

/**
 * Tests an account against its host and stores the result: who the
 * credential is, its scopes and expiry, access to each repository it serves,
 * and the permissions it lacks.
 *
 * @param {CheckDeps} deps - Services and host access
 * @param {string} idOrLabel - The account
 * @param {{projectId?:string}} [options] - The project, for one of its own
 * accounts
 * @returns {Promise<GitCheck>} The result
 */
export const testAccount = async (deps, idOrLabel, options) => {
  const account = await deps.services.git.getAccount(idOrLabel, options);
  const served = await servedRepos(deps, account);
  const now = deps.host.now();
  /** @type {GitCheck} */
  let check;
  /** @type {number | null | undefined} */
  let expiresAt;
  try {
    const found = await probeAccount(deps, account, served);
    if (account.method === 'cli') {
      delete found.expiresAt;
    } else {
      ({ expiresAt } = found);
    }
    const expiry = signInExpiry(
      { ...account, expiresAt: found.expiresAt ?? null },
      now
    );
    check = summarize(
      { ...found, expiresAt: expiry },
      { now, served: served.length }
    );
    if (check.scopes) {
      check.scopes = scopeSummary(check.scopes);
    }
    if (account.method === 'cli') {
      const problem = await cliHealth(deps.services, account, now);
      if (problem && check.status !== 'fail') {
        check.status = 'warn';
        check.detail += `, ${problem}`;
      }
    }
  } catch (error) {
    check = {
      status: 'fail',
      at: now,
      detail: scrubError(error),
      missing: isVespiaryError(error) ? requiredFor(account) : [],
    };
  }

  if (account.method === 'cli') {
    check.detail += `. ${CLI_SESSION_HINT}`;
  }
  return deps.services.git.recordAccountCheck(account.id, {
    check,
    expiresAt,
    tested: account,
  });
};

/**
 * Checks a profile and stores the result: whether the user who signs for it
 * lists its key. (The email is checked when the profile is saved.) A host
 * that cannot be reached leaves the check undecided, not failed.
 *
 * @param {CheckDeps} deps - Services and host access
 * @param {string} id - The profile
 * @returns {Promise<GitCheck>} The result
 */
export const checkProfile = async (deps, id) => {
  const profile = await deps.services.git.getProfile(id);
  const now = deps.host.now();
  /** @type {GitCheck} */
  let check;
  if (profile.signing === 'none') {
    check = { status: 'ok', at: now, detail: 'commits are not signed' };
  } else {
    try {
      check = await keyRegistered(deps, profile);
    } catch (error) {
      check =
        isVespiaryError(error) && error.code === 'E_UNAVAILABLE'
          ? {
              status: 'warn',
              at: now,
              detail: `can't check now: ${scrubError(error)}`,
            }
          : { status: 'fail', at: now, detail: scrubError(error) };
    }
  }

  check = scrubRecord(check);
  check.detail = scrubText(check.detail, 500);
  await deps.services.git.recordProfileCheck(
    profile.id,
    profile.updatedAt,
    check
  );

  return check;
};
