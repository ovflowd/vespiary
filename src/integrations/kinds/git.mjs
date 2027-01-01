import { testAccount } from '#git/checks.mjs';
import { signInExpiry } from '#git/credentials.mjs';
import { parseRemote } from '#git/remote.mjs';

import { integration, joinDetail, stampOf, usersOfKind } from '../shared.mjs';

/** @import { TestDeps } from '../types.d.ts' */
/** @import { GitAccount, GitMapping } from '#git/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   IntegrationAdapter,
 *   IntegrationStatus,
 *   IntegrationUser,
 *   ListContext,
 * } from '../types.d.ts'
 */

const METHOD_TEXT = /** @type {Record<string, string>} */ ({
  'github-app': 'GitHub App',
  token: 'token',
  oauth: 'device sign-in',
  ssh: 'SSH key',
  cli: 'CLI sign-in',
});

/**
 * Adds a user to its account's list.
 *
 * @param {Map<string, IntegrationUser[]>} users - Users by account id
 * @param {string | null} accountId - The account it uses
 * @param {IntegrationUser} user - The user
 * @returns {void}
 */
const addUser = (users, accountId, user) => {
  if (accountId) {
    users.set(accountId, [...(users.get(accountId) ?? []), user]);
  }
};

/**
 * The projects that use their host's default account, for want of one of
 * their own.
 *
 * @param {Services} services - Git and projects
 * @param {GitMapping[]} mappings - Every mapping
 * @returns {Promise<{ accountId: string, projectId: string, name: string }[]>}
 * Each project and its default account
 */
const defaultUsers = async (services, mappings) => {
  const accounts = await services.git.listAccounts();
  const projects = await services.projects.list();
  const mapped = new Set(
    mappings.filter(mapping => mapping.accountId).map(item => item.projectId)
  );
  const defaults = new Map(
    accounts
      .filter(account => account.isDefault)
      .map(account => [account.host.toLowerCase(), account.id])
  );

  return projects.flatMap(project => {
    const repo =
      project.sourceKind === 'git' && !mapped.has(project.id)
        ? parseRemote(project.source)
        : null;
    const accountId = repo ? defaults.get(repo.host.toLowerCase()) : undefined;

    return accountId
      ? [{ accountId, projectId: project.id, name: project.name }]
      : [];
  });
};

/**
 * What uses each account: projects mapped to it and profiles tied to it,
 * which `--force` unties, GitHub runner pools registering with it, which must
 * be removed or moved first, and projects that fall back to it as their
 * host's default, which never stop its removal.
 *
 * @param {Services} services - Git, projects and runners
 * @returns {Promise<Map<string, IntegrationUser[]>>} Users by account id
 */
const usersByAccount = async services => {
  const mappings = await services.git.listMappings();
  const profiles = await services.git.listProfiles();
  const projects = await services.projects.list();
  const pools = await services.runners.listPools();
  const names = new Map(projects.map(project => [project.id, project.name]));
  /** @type {Map<string, IntegrationUser[]>} */
  const users = new Map();

  for (const mapping of mappings) {
    addUser(users, mapping.accountId, {
      kind: 'project',
      id: mapping.projectId,
      name: names.get(mapping.projectId) ?? mapping.projectId,
      detachable: true,
    });
    addUser(users, mapping.projectsAccountId ?? null, {
      kind: 'github-projects',
      id: mapping.projectId,
      name: names.get(mapping.projectId) ?? mapping.projectId,
      detachable: true,
    });
  }

  const fallbacks = await defaultUsers(services, mappings);

  for (const used of fallbacks) {
    addUser(users, used.accountId, {
      kind: 'project',
      id: used.projectId,
      name: used.name,
      detachable: true,
      fallback: true,
    });
  }

  for (const profile of profiles) {
    addUser(users, profile.accountId, {
      kind: 'profile',
      id: profile.id,
      name: profile.name,
      detachable: true,
    });
  }

  for (const pool of pools) {
    const account = pool.kind === 'github' ? pool.options.account : null;

    addUser(users, typeof account === 'string' ? account : null, {
      kind: 'runner-pool',
      id: pool.id,
      name: pool.name,
      detachable: false,
    });
  }

  return users;
};

/**
 * Whether an account works, from its own last test: a warning still works,
 * with what it lacks in the detail.
 *
 * @param {GitAccount} account - The account
 * @param {number} now - The time
 * @returns {{ status: IntegrationStatus, detail: string | null }} The status
 */
const accountStatus = (account, now) => {
  if (account.expiresAt !== null && account.expiresAt <= now) {
    return { status: 'failing', detail: 'its token expired' };
  }

  if (account.connection && Object.keys(account.connection.needs).length) {
    return { status: 'needs_setup', detail: 'Needs more permissions' };
  }

  const check = account.lastCheck;

  if (!check) {
    return { status: account.connection ? 'ok' : 'untested', detail: null };
  }

  return {
    status: check.status === 'fail' ? 'failing' : 'ok',
    detail: check.status === 'ok' ? null : check.detail,
  };
};

/**
 * Lists the git accounts.
 *
 * @param {Services} services - Git, projects and runners
 * @param {ListContext} context - The time
 * @returns {ReturnType<IntegrationAdapter['list']>} The integrations
 */
const list = async (services, { now }) => {
  const accounts = await services.git.listAccounts();
  const users = await usersByAccount(services);

  return accounts.map(record => {
    const account = { ...record, expiresAt: signInExpiry(record, now) };
    const { status, detail } = accountStatus(account, now);

    return integration({
      hasSecret: account.hasSecret,
      lastErrorClass:
        account.expiresAt !== null && account.expiresAt <= now
          ? 'auth'
          : account.lastErrorClass,
      group: 'git',
      ref: account.id,
      kind: account.hostType === 'generic' ? 'git' : account.hostType,
      name: account.label,
      status,
      detail: joinDetail([
        account.host,
        METHOD_TEXT[account.method] ?? account.method,
        account.isDefault && 'default',
        detail,
      ]),
      users: users.get(account.id) ?? [],
      checkedAt:
        account.connection?.inspection.verifiedAt ??
        account.lastCheck?.at ??
        null,
      signIn:
        account.method === 'cli' ||
        (account.method === 'oauth' && Boolean(account.clientId)),
      // The account keeps its own last check, which a new secret clears.
      stamp: stampOf([account.updatedAt]),
    });
  });
};

/**
 * Unties projects and profiles from an account: projects fall back to their
 * host's default account, and keep their profile. Their GitHub Projects are
 * read with that account again.
 *
 * @param {Services} services - Git
 * @param {IntegrationUser[]} users - The users to untie
 * @returns {Promise<void>}
 */
const detach = async (services, users) => {
  const projects = new Set(usersOfKind(users, 'project').map(user => user.id));
  /** @type {GitMapping[]} */
  const mappings = await services.git.listMappings();

  for (const mapping of mappings) {
    if (projects.has(mapping.projectId)) {
      await services.git.setMapping(mapping.projectId, {
        accountId: null,
        profileId: mapping.profileId,
        tools: mapping.tools,
      });
    }
  }

  for (const user of usersOfKind(users, 'github-projects')) {
    await services.git.setProjectsAccount(user.id, null);
  }

  for (const user of usersOfKind(users, 'profile')) {
    await services.git.updateProfile(user.id, { accountId: null });
  }
};

/** @type {IntegrationAdapter} */
export const gitIntegrations = {
  group: 'git',
  removeAction: 'git.account.delete',
  list,

  /**
   * Tests an account against its host, as `git accounts test` does, and
   * keeps the check on the account.
   *
   * @param {TestDeps} deps - Services and the host
   * @param {string} ref - The account id
   * @returns {ReturnType<IntegrationAdapter['test']>} The outcome
   */
  async test(deps, ref) {
    const check = await testAccount(
      { services: deps.services, host: deps.git, home: deps.home },
      ref
    );

    return { ok: check.status !== 'fail', detail: check.detail };
  },

  detach,

  /**
   * Removes an account and its secret; the service refuses while anything
   * still uses it.
   *
   * @param {Services} services - Git
   * @param {string} ref - The account id
   * @returns {Promise<void>}
   */
  async remove(services, ref) {
    await services.git.removeAccount(ref);
  },
};
