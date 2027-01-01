/**
 * The accounts that belong to one project: a token entered for it alone, and
 * which account its GitHub Projects are read with. A project's account is not
 * listed, defaulted or chosen anywhere else, and goes with the project.
 */
import { notFound } from '#core/errors.mjs';
import { forReference } from '#store/sql.mjs';

import { readAccount } from './git-account-check.mjs';
import { createAccount, listAccounts, removeAccount } from './git-accounts.mjs';
import { accountRef } from './git-profiles.mjs';
import { changed } from './git-records.mjs';

/** @import { GitAccountRecord } from '#git/types.d.ts' */
/** @import { input } from 'zod' */
/** @import { accountCreate } from './git-records.mjs' */
/** @import { AccountDeps } from './git-accounts.mjs' */

/** @typedef {keyof typeof PROJECT_TOKENS} TokenUse */

/**
 * What a project's own token can be for: what it is called, and the column of
 * the project's mapping that names it.
 */
export const PROJECT_TOKENS = Object.freeze({
  git: { label: 'Project token', column: 'account_id' },
  'github-projects': {
    label: 'GitHub Projects token',
    column: 'projects_account_id',
  },
});

/**
 * Lists the accounts of every project.
 *
 * @param {AccountDeps} deps - The store
 * @returns {Promise<GitAccountRecord[]>} The accounts, each with its project
 */
export const listProjectAccounts = async deps => {
  const rows = await deps.store.all(
    'SELECT * FROM git_accounts WHERE project_id IS NOT NULL ORDER BY label'
  );

  return Promise.all(rows.map(row => readAccount(deps, row)));
};

/**
 * @param {AccountDeps} deps - The store, inside a transaction
 * @param {string} projectId - The project
 * @returns {Promise<void>} Once it is known to stay until the transaction ends
 */
const keepProject = async (deps, projectId) => {
  const project = await deps.store.get(
    `SELECT id FROM projects WHERE id = ?${forReference(deps.store)}`,
    [projectId]
  );
  if (!project) {
    throw notFound(`project ${projectId} not found`);
  }
};

/**
 * Removes a project's account, which only its own mapping can name.
 *
 * @param {AccountDeps & { projectId: string }} scope - The project
 * @param {string} id - The account
 * @returns {Promise<void>}
 */
const drop = async (scope, id) => {
  for (const column of ['account_id', 'projects_account_id']) {
    await scope.store.run(
      `UPDATE git_mappings SET ${column} = NULL WHERE ${column} = ?`,
      [id]
    );
  }
  await removeAccount(scope, id, { idOnly: true });
};

/**
 * Removes the project's token of one use, if it has one.
 *
 * @param {AccountDeps & { projectId: string }} scope - The project
 * @param {string} label - What the token is called
 * @returns {Promise<boolean>} Whether there was one
 */
const dropToken = async (scope, label) => {
  const held = await listAccounts(scope);
  const old = held.find(account => account.label === label);
  if (old) {
    await drop(scope, old.id);
  }

  return Boolean(old);
};

/**
 * Writes one account choice of a project's mapping, and no other.
 *
 * @param {AccountDeps} deps - The store and clock, inside a transaction
 * @param {string} projectId - The project
 * @param {string} column - `account_id` or `projects_account_id`
 * @param {string | null} accountId - The account, null for the default
 * @returns {Promise<void>}
 */
const choose = async (deps, projectId, column, accountId) => {
  const now = deps.clock.now();
  if (accountId) {
    await deps.store.run(
      `INSERT INTO git_mappings (project_id, tools, updated_at) VALUES (?, 0, ?)
       ON CONFLICT (project_id) DO NOTHING`,
      [projectId, now]
    );
  }
  await deps.store.run(
    `UPDATE git_mappings SET ${column} = ?, updated_at = ? WHERE project_id = ?`,
    [accountId, now, projectId]
  );
  await changed(deps, 'mapping', projectId);
};

/**
 * Stores a token for one project, in place of the one it had for the same use,
 * and has the project use it.
 *
 * @param {AccountDeps} deps - The store, transactor, clock and secrets
 * @param {string} projectId - The project
 * @param {TokenUse} use - What it is for
 * @param {Pick<input<typeof accountCreate>, 'host' | 'hostType' | 'apiUrl' | 'secret'>} token
 * - The token, and the host it is for
 * @returns {Promise<GitAccountRecord>} The account that holds it
 */
export const setProjectToken = async (deps, projectId, use, token) => {
  const { label, column } = PROJECT_TOKENS[use];
  const scope = { ...deps, projectId };

  return deps.tx.run(async () => {
    await keepProject(deps, projectId);
    await dropToken(scope, label);
    // The label is unique in the table, so a project's carries its id.
    const account = await createAccount(scope, {
      ...token,
      label: `${projectId}/${label}`,
      method: 'token',
    });
    await choose(deps, projectId, column, account.id);

    return account;
  });
};

/**
 * Removes a project's own token; the project goes back to the default.
 *
 * @param {AccountDeps} deps - The store, transactor, clock and secrets
 * @param {string} projectId - The project
 * @param {TokenUse} use - What it is for
 * @returns {Promise<void>}
 */
export const removeProjectToken = async (deps, projectId, use) => {
  await deps.tx.run(async () => {
    const scope = { ...deps, projectId };
    const removed = await dropToken(scope, PROJECT_TOKENS[use].label);
    if (!removed) {
      throw notFound(`project ${projectId} has no token of its own for this`);
    }
  });
};

/**
 * Removes every account of a project that is being removed.
 *
 * @param {AccountDeps} deps - The store, transactor and secrets
 * @param {string} projectId - The project
 * @returns {Promise<void>}
 */
export const removeProjectAccounts = async (deps, projectId) => {
  const scope = { ...deps, projectId };
  await deps.tx.run(async () => {
    const held = await listAccounts(scope);
    for (const account of held) {
      await drop(scope, account.id);
    }
  });
};

/**
 * Sets which account a project's GitHub Projects are read with.
 *
 * @param {AccountDeps} deps - The store, transactor and clock
 * @param {string} projectId - The project
 * @param {string | null} accountId - A shared account or the project's own,
 * null for the account the project uses
 * @returns {Promise<string | null>} The id stored
 */
export const setProjectsAccount = (deps, projectId, accountId) =>
  deps.tx.run(async () => {
    await keepProject(deps, projectId);
    const id = await accountRef({ ...deps, projectId }, accountId);
    await choose(deps, projectId, 'projects_account_id', id ?? null);

    return id ?? null;
  });
