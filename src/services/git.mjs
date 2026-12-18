import { notFound } from '#core/errors.mjs';
import { redactUrl } from '#core/url.mjs';

import {
  createAccount,
  defaultAccount,
  getAccount,
  listAccounts,
  recordAccountCheck,
  removeAccount,
  updateAccount,
} from './git-accounts.mjs';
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
import { changed, mappingSet, toMapping } from './git-records.mjs';
import { bindOperations, parseInput, toFlag } from './utils.mjs';

export { githubUser, hostName, publicView } from './git-records.mjs';

/** @import { GitMapping } from '#git/types.d.ts' */
/** @import { Project, SecretsService, ServiceDeps } from './types.d.ts' */

/**
 * Read the legacy login only for a job grant. Never apply it to a different
 * source if the project changed since the grant started resolving.
 * @param {ServiceDeps} deps - The store
 * @param {Project} project - The job's git project
 * @returns {Promise<string | undefined>} The original encoded login, if any
 */
const legacyLogin = async ({ store }, project) => {
  const row = await store.get(
    "SELECT source FROM projects WHERE id = ? AND source_kind = 'git'",
    [project.id]
  );
  if (
    !row ||
    row.source === project.source ||
    redactUrl(row.source) !== project.source
  ) {
    return undefined;
  }
  return /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)@/i.exec(row.source)?.[1];
};

/**
 * Lists every project's mapping.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<GitMapping[]>} The mappings
 */
const listMappings = async ({ store }) => {
  const rows = await store.all(
    'SELECT * FROM git_mappings ORDER BY project_id'
  );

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
  const row = await store.get(
    'SELECT * FROM git_mappings WHERE project_id = ?',
    [projectId]
  );

  return row ? toMapping(row) : null;
};

/**
 * Sets the account, profile and gh/glab access of a project.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} projectId - The project id (checked by the caller)
 * @param {import('zod').input<typeof mappingSet>} input - The mapping
 * @returns {Promise<GitMapping>} The mapping
 */
const setMapping = async (deps, projectId, input) => {
  const data = parseInput(mappingSet, input, 'git mapping');
  const accountId = await accountRef(deps, data.accountId);
  let profileId = null;
  if (data.profileId) {
    const profile = await getProfile(deps, data.profileId);
    profileId = profile.id;
  }

  const now = deps.clock.now();
  await deps.tx.run(async () => {
    await deps.store.run('DELETE FROM git_mappings WHERE project_id = ?', [
      projectId,
    ]);
    await deps.store.run(
      'INSERT INTO git_mappings (project_id, account_id, profile_id, tools, updated_at) VALUES (?, ?, ?, ?, ?)',
      [projectId, accountId ?? null, profileId, toFlag(data.tools), now]
    );
    await changed(deps, 'mapping', projectId);
  });

  return {
    projectId,
    accountId: accountId ?? null,
    profileId,
    tools: data.tools,
    updatedAt: now,
  };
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

/**
 * Git accounts, profiles and per-project mappings. Records carry their secret
 * refs for in-process use; routes return `publicView`.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {{ secrets: SecretsService }} services - Where secrets go
 * @returns The git service
 */
export const createGitService = (deps, { secrets }) =>
  bindOperations(
    { ...deps, secretsService: secrets },
    {
      legacyLogin,
      listAccounts,
      getAccount,
      defaultAccount,
      createAccount,
      updateAccount,
      recordAccountCheck,
      removeAccount,
      listProfiles,
      getProfile,
      defaultProfile,
      createProfile,
      updateProfile,
      recordProfileCheck,
      removeProfile,
      listMappings,
      getMapping,
      setMapping,
      removeMapping,
    }
  );
