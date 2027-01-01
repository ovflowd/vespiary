import { invalid, notFound } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { parseInput } from '#core/validation.mjs';
import { toFlag } from '#store/columns.mjs';
import { forReference } from '#store/sql.mjs';

import {
  createAccount,
  defaultAccount,
  getAccount,
  listAccounts,
  refreshCliSecret,
  recordAccountCheck,
  removeAccount,
  updateAccount,
} from './git-accounts.mjs';
import { addressesOfPeople } from './git-addresses.mjs';
import { oauthSnapshot, secretSnapshot } from './git-credential.mjs';
import {
  addGitLink,
  gitLinks,
  gitLinksByPerson,
  personOfHostAccount,
  removeGitLink,
} from './git-links.mjs';
import {
  addName,
  assertPasskeysSame,
  disconnect,
  disconnectedBy,
  forgetRemoved,
  listAllAccounts,
  makeDefault,
  ownAccounts,
  ownDefaultAccount,
  ownDefaultProfile,
  ownNames,
  passkeyGiven,
} from './git-personal.mjs';
import {
  accountRef,
  createProfile,
  defaultProfile,
  getProfile,
  listProfiles,
  recordProfileCheck,
  removeProfile,
  updateProfile,
} from './git-profiles.mjs';
import {
  listProjectAccounts,
  removeProjectAccounts,
  removeProjectToken,
  setProjectsAccount,
  setProjectToken,
} from './git-project.mjs';
import { changed, mappingSet, toMapping } from './git-records.mjs';
import { refreshAlone } from './git-refresh.mjs';

/** @import { input } from 'zod' */

export { githubUser, hostName, publicView } from './git-records.mjs';

/** @import { GitMapping } from '#git/types.d.ts' */
/** @import { SecretsService, ServiceDeps } from './types.d.ts' */
/** @import { BoundOperations } from './types.d.ts' */

/**
 * What every read of a mapping asks. 0.3 lets owners choose a person's account
 * or name there; the project then goes on without it.
 */
const MAPPINGS = `SELECT project_id, tools, updated_at,
    CASE WHEN account_id IN (SELECT id FROM git_accounts WHERE person_id IS NOT NULL)
      THEN NULL ELSE account_id END AS account_id,
    CASE WHEN profile_id IN (SELECT id FROM git_profiles WHERE person_id IS NOT NULL)
      THEN NULL ELSE profile_id END AS profile_id,
    projects_account_id
  FROM git_mappings`;

/**
 * Lists every project's mapping.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<GitMapping[]>} The mappings
 */
const listMappings = async ({ store }) => {
  const rows = await store.all(`${MAPPINGS} ORDER BY project_id`);

  return rows.map(toMapping);
};

/**
 * A project's mapping, if it has one.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} projectId - The project id
 * @returns {Promise<GitMapping | null>} The mapping
 */
const getMapping = async ({ store }, projectId) => {
  const row = await store.get(`${MAPPINGS} WHERE project_id = ?`, [projectId]);

  return row ? toMapping(row) : null;
};

/**
 * Sets the account, profile and gh/glab access of a project.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} projectId - The project id
 * @param {input<typeof mappingSet>} input - The mapping
 * @returns {Promise<GitMapping>} The mapping
 */
const setMapping = (deps, projectId, input) => {
  const data = parseInput(mappingSet, input, 'git mapping');
  const now = deps.clock.now();

  const lock = forReference(deps.store);

  return deps.tx.run(async () => {
    const project = await deps.store.get(
      `SELECT id FROM projects WHERE id = ?${lock}`,
      [projectId]
    );
    if (!project) {
      throw notFound(`project ${projectId} not found`);
    }

    const accountId = await accountRef({ ...deps, projectId }, data.accountId);
    let profileId = null;
    if (data.profileId) {
      const profile = await getProfile(deps, data.profileId, lock);
      profileId = profile.id;
    }

    // One statement: a GitHub Projects choice committed meanwhile is kept.
    const saved = await deps.store.get(
      `INSERT INTO git_mappings (project_id, account_id, profile_id, tools, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET account_id = excluded.account_id,
         profile_id = excluded.profile_id, tools = excluded.tools,
         updated_at = excluded.updated_at
       RETURNING projects_account_id`,
      [projectId, accountId ?? null, profileId, toFlag(data.tools), now]
    );
    const projectsAccountId = saved?.projects_account_id ?? null;
    await changed(deps, 'mapping', projectId);

    return {
      projectId,
      accountId: accountId ?? null,
      profileId,
      tools: data.tools,
      updatedAt: now,
      ...(projectsAccountId ? { projectsAccountId } : {}),
    };
  });
};

/**
 * Removes a project's mapping: the defaults apply again.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} projectId - The project id
 * @returns {Promise<void>}
 */
const removeMapping = async (deps, projectId) => {
  await deps.tx.run(async () => {
    const result = await deps.store.run(
      'DELETE FROM git_mappings WHERE project_id = ?',
      [projectId]
    );
    if (result.changes === 0) {
      throw notFound(`project ${projectId} has no git mapping`);
    }

    await changed(deps, 'mapping', projectId);
  });
};

/** What a person's accounts have in common with Vespiary's. */
const ACCOUNTS = {
  listAccounts,
  getAccount,
  secretSnapshot,
  oauthSnapshot,
  createAccount,
  updateAccount,
  refreshCliSecret,
  recordAccountCheck,
  listProfiles,
  getProfile,
  removeProfile,
  refreshAlone,
};

/**
 * Git accounts, profiles and per-project mappings. Records carry their secret
 * refs for in-process use; routes return `publicView`.
 *
 * All of it is Vespiary's own. `of` gives one person's accounts and names, and
 * nothing gives them to a caller that names nobody but `listAllAccounts`.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {{ secrets: SecretsService }} services - Where secrets go
 * @returns {BoundOperations<{ listAccounts: typeof listAccounts, getAccount:
 * typeof getAccount, secretSnapshot: typeof secretSnapshot, oauthSnapshot:
 * typeof oauthSnapshot, createAccount: typeof createAccount, updateAccount:
 * typeof updateAccount, refreshCliSecret: typeof refreshCliSecret,
 * recordAccountCheck: typeof recordAccountCheck, listProfiles: typeof
 * listProfiles, getProfile: typeof getProfile, removeProfile: typeof
 * removeProfile, addressesOfPeople: typeof addressesOfPeople, listAllAccounts: typeof listAllAccounts, defaultAccount:
 * typeof defaultAccount, removeAccount: typeof removeAccount, defaultProfile:
 * typeof defaultProfile, createProfile: typeof createProfile, updateProfile:
 * typeof updateProfile, recordProfileCheck: typeof recordProfileCheck,
 * listMappings: typeof listMappings, getMapping: typeof getMapping, setMapping:
 * typeof setMapping, removeMapping: typeof removeMapping, disconnectedBy:
 * typeof disconnectedBy, forgetRemoved: typeof forgetRemoved, refreshAlone:
 * typeof refreshAlone, personOfHostAccount: typeof personOfHostAccount,
 * gitLinksByPerson: typeof gitLinksByPerson, listProjectAccounts: typeof
 * listProjectAccounts, setProjectToken: typeof setProjectToken,
 * removeProjectToken: typeof removeProjectToken, removeProjectAccounts: typeof
 * removeProjectAccounts, setProjectsAccount: typeof setProjectsAccount }> & { of:
 * (personId: string) => BoundOperations<{ listAccounts: typeof listAccounts,
 * getAccount: typeof getAccount, secretSnapshot: typeof secretSnapshot,
 * oauthSnapshot: typeof oauthSnapshot, createAccount: typeof createAccount,
 * updateAccount: typeof updateAccount, refreshCliSecret: typeof
 * refreshCliSecret, recordAccountCheck: typeof recordAccountCheck,
 * listProfiles: typeof listProfiles, getProfile: typeof getProfile,
 * removeProfile: typeof removeProfile, refreshAlone: typeof refreshAlone,
 * ownAccounts: typeof ownAccounts, ownNames: typeof ownNames, defaultAccount: typeof ownDefaultAccount,
 * defaultProfile: typeof ownDefaultProfile, addName: typeof addName,
 * makeDefault: typeof makeDefault, disconnect: typeof disconnect, passkeyGiven:
 * typeof passkeyGiven, assertPasskeysSame: typeof assertPasskeysSame, gitLinks:
 * typeof gitLinks, addGitLink: typeof addGitLink, removeGitLink: typeof
 * removeGitLink }> }} The
 * account, profile and mapping operations.
 */
export const createGitService = (deps, { secrets }) => {
  const shared = { ...deps, secretsService: secrets };

  return {
    ...bindOperations(shared, {
      ...ACCOUNTS,
      listAllAccounts,
      addressesOfPeople,
      defaultAccount,
      removeAccount,
      defaultProfile,
      createProfile,
      updateProfile,
      recordProfileCheck,
      listMappings,
      getMapping,
      setMapping,
      removeMapping,
      disconnectedBy,
      forgetRemoved,
      personOfHostAccount,
      gitLinksByPerson,
      listProjectAccounts,
      setProjectToken,
      removeProjectToken,
      removeProjectAccounts,
      setProjectsAccount,
    }),

    /**
     * What a person stored for themselves.
     *
     * @param {string} personId - The person
     * @returns {BoundOperations<{ listAccounts: typeof listAccounts,
     * getAccount: typeof getAccount, secretSnapshot: typeof secretSnapshot,
     * oauthSnapshot: typeof oauthSnapshot, createAccount: typeof createAccount,
     * updateAccount: typeof updateAccount, refreshCliSecret: typeof
     * refreshCliSecret, recordAccountCheck: typeof recordAccountCheck,
     * listProfiles: typeof listProfiles, getProfile: typeof getProfile,
     * removeProfile: typeof removeProfile, refreshAlone: typeof refreshAlone,
     * ownAccounts: typeof ownAccounts,
     * ownNames: typeof ownNames, defaultAccount: typeof ownDefaultAccount,
     * defaultProfile: typeof ownDefaultProfile, addName: typeof addName,
     * makeDefault: typeof makeDefault, disconnect: typeof disconnect,
     * passkeyGiven: typeof passkeyGiven, assertPasskeysSame: typeof
     * assertPasskeysSame, gitLinks: typeof gitLinks, addGitLink: typeof
     * addGitLink, removeGitLink: typeof removeGitLink
     * }>} The operations on that person's accounts, names and links.
     */
    of: personId => {
      if (!personId) {
        throw invalid('say whose Git accounts');
      }

      return bindOperations(
        { ...shared, personId },
        {
          ...ACCOUNTS,
          ownAccounts,
          ownNames,
          defaultAccount: ownDefaultAccount,
          defaultProfile: ownDefaultProfile,
          addName,
          makeDefault,
          disconnect,
          passkeyGiven,
          assertPasskeysSame,
          gitLinks,
          addGitLink,
          removeGitLink,
        }
      );
    },
  };
};
