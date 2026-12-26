import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MINUTE_MS } from '#core/constants.mjs';
import { git, gitEnvironmentFrom } from '#executor/git.mjs';
import { transportFor } from '#git/credentials.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { apiBase, installationBase, relativeRepository } from '#git/hosts.mjs';
import { revokeInstallationToken } from '#git/minting.mjs';
import { parseRemote, safeSource } from '#git/remote.mjs';
import { prepareTransport } from '#git/transport.mjs';

/** @import { Paths } from '#core/types.d.ts' */

/**
 * @import {
 *   GitService,
 *   SecretsService,
 *   ServiceDeps,
 *   SettingsService,
 * } from './types.d.ts'
 */
/** @import { GitAccountRecord, RepoRef } from '#git/types.d.ts' */
/** @typedef {ServiceDeps & {paths:Paths,git:GitService,settings:SettingsService,secretsService:SecretsService}} ProjectDeps */

/**
 * Reject stale or incomplete checks. A successful installation or SSH
 * read still needs a live write probe.
 *
 * @param {GitAccountRecord} account - Selected credential
 * @param {RepoRef} repo - Target repository
 * @param {number} now - Current time in milliseconds
 * @returns {boolean|null} Write permission or null to probe
 */
const writeEvidence = (account, repo, now) => {
  const check = account.lastCheck;
  if (!check) {
    return account.method === 'ssh' ? null : false;
  }
  if (
    check.status !== 'ok' ||
    check.missing?.length ||
    !Number.isFinite(check.at) ||
    check.at > now ||
    now - check.at > 5 * MINUTE_MS
  ) {
    return false;
  }
  const permission = check.repos?.find(entry => entry.repo === repo.path);
  if (permission?.ok === false) {
    return false;
  }
  return checkedWrite(account, permission);
};

/**
 * Only token checks directly test write permission on the repository.
 *
 * @param {GitAccountRecord} account - Selected credential
 * @param {{ok:boolean,canWrite?:boolean}|undefined} permission - Repository result
 * @returns {boolean|null} Write permission or null to probe
 */
const checkedWrite = (account, permission) => {
  if (account.method === 'github-app') {
    return account.lastCheck?.scopes?.includes('contents:write') ? null : false;
  }
  if (account.method === 'ssh') {
    return null;
  }
  const check = account.lastCheck;
  if (
    account.hostType === 'gitlab' &&
    !check?.scopes?.some(
      scope => scope === 'api' || scope === 'write_repository'
    )
  ) {
    return false;
  }
  return (
    check?.missing?.length === 0 &&
    permission?.ok === true &&
    permission.canWrite === true
  );
};

/**
 * Uses a repository permission when known, otherwise checks Git with the
 * credential the executor will use. A failed check still allows import.
 *
 * @param {ProjectDeps} deps - Services
 * @param {string} source - New project's URL
 * @param {true|string} choice - Automatic or a selected account
 * @returns {Promise<{enabled:boolean,accountId:string|null}>} Push setting and any mapping needed
 */
export const pushDefault = async (deps, source, choice) => {
  const local = { enabled: false, accountId: null };
  if (!safeSource(source)) {
    return local;
  }
  const repo = parseRemote(source);
  if (!repo || repo.transport === 'other') {
    return local;
  }
  let accounts;
  if (choice === true) {
    accounts = await deps.git.listAccounts();
  } else {
    const selected = await deps.git.getAccount(choice);
    accounts = [selected];
  }
  const matches = accounts.filter(account =>
    relativeRepository(installationBase(account), repo, account.method)
  );
  if (!matches.length && choice === true) {
    const enabled = await probePush(source, {});
    return { enabled, accountId: null };
  }
  const [account] = matches;
  const now = deps.clock.now();
  if (
    !account ||
    matches.length !== 1 ||
    (account.expiresAt !== null && account.expiresAt <= now)
  ) {
    return local;
  }
  const evidence = writeEvidence(account, repo, now);
  let enabled = evidence === true;
  if (evidence === null) {
    enabled = await checkCredential(deps, account, repo, source);
  }
  return enabled ? { enabled, accountId: account.id } : local;
};

/**
 * Checks the account with the same temporary helper as a clone.
 *
 * @param {ProjectDeps} deps - Services
 * @param {GitAccountRecord} account - Matching Git account
 * @param {RepoRef} repo - Remote repository
 * @param {string} source - Clone URL
 * @returns {Promise<boolean>} Whether Git accepted the credential
 */
const checkCredential = async (deps, account, repo, source) => {
  try {
    const services = { git: deps.git, secrets: deps.secretsService };
    const host = hostDeps({ ...deps, services: { settings: deps.settings } });
    const { transport, checkCurrent } = await transportFor(
      { services, host },
      account,
      repo,
      true
    );
    try {
      const prepared = await prepareTransport(deps.paths.home, transport);
      try {
        await checkCurrent?.();
        const enabled = await probePush(source, prepared.env);
        return enabled;
      } finally {
        await prepared.dispose();
      }
    } finally {
      if (account.method === 'github-app' && transport.kind === 'https') {
        await revokeInstallationToken(
          host,
          /** @type {string} */ (apiBase(account)),
          transport.password
        );
      }
    }
  } catch {
    return false;
  }
};

/**
 * Tests the daemon's own credentials without publishing a branch.
 *
 * @param {string} source - Remote URL
 * @param {Record<string,string>} auth - Transport environment
 * @returns {Promise<boolean>} Whether git can open the push transport
 */
const probePush = async (source, auth) => {
  // An empty tree is enough for a dry run. Never use a user's checkout or
  // send repository data while checking receive-pack access.
  const cwd = await mkdtemp(join(tmpdir(), 'vespiary-probe-'));
  const options = {
    cwd,
    env: { ...gitEnvironmentFrom(process.env), ...auth },
    timeoutMs: 5000,
  };
  try {
    await git(['init', '--quiet', '--bare'], options);
    const tree = await git(['write-tree'], options);
    await git(
      [
        'push',
        '--dry-run',
        '--no-verify',
        '--',
        source,
        `${tree.trim()}:refs/heads/vespiary/probe`,
      ],
      options
    );
    return true;
  } catch {
    return false;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};
