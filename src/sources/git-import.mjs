import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { accountSecret } from '#git/credentials.mjs';
import { installationBase, installationRepository } from '#git/hosts.mjs';
import { assertJobTools } from '#git/job-tools.mjs';
import { knownSecrets } from '#git/known-secrets.mjs';
import { parseRemote, safeRemote } from '#git/remote.mjs';
import { parseInput } from '#services/utils.mjs';

import { findRepo } from './account-repos.mjs';

export { accountRepos, gitSources } from './account-repos.mjs';
export { repoBranches } from './repo-branches.mjs';

/** @import { GitAccountRecord, HostDeps } from '#git/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */

/**
 * @typedef {object} GitImportDeps
 * @property {Services} services - The services
 * @property {HostDeps} host - fetch, the clock and the git binary
 * @property {string} home - VESPIARY_HOME, for credential helpers
 */

export const importSchema = z.strictObject({
  account: z.string().min(1).max(100),
  repo: z.string().min(1).max(2000),
  name: z.string().min(1).max(63),
  branch: z.string().min(1).max(200).nullable().optional(),
  setupCommand: z.string().min(1).max(4000).nullable().optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).optional(),
  pushBranches: z.boolean().optional(),
  profile: z.string().min(1).max(100).nullable().optional(),
  tools: z.boolean().optional(),
});

/**
 * The URL a project from the listing clones: HTTPS for token accounts, SSH
 * for key accounts. A URL given as `repo` is used as it is.
 *
 * @param {GitImportDeps} deps - Services and host access
 * @param {GitAccountRecord} account - The account
 * @param {string} repo - `owner/repo`, GitLab's id, or a URL
 * @returns {Promise<{source:string, push:boolean | null}>} Clone URL and push permission
 */
const cloneUrl = async (deps, account, repo) => {
  if (repo.includes(':')) {
    return { source: repo, push: null };
  }

  const found = await findRepo(deps, account.id, repo, true);
  const url =
    account.method === 'ssh'
      ? (found.sshUrl ?? `git@${account.host}:${found.path}.git`)
      : (found.cloneUrl ?? `https://${account.host}/${found.path}.git`);

  return { source: url, push: found.canPush };
};

/**
 * Creates a git project from a Git account's repository, and maps it to that
 * account (and a profile, and gh/glab for its jobs, when asked), so clones,
 * fetches and pushes use the account's credential. gh/glab are refused, before
 * anything is created, unless the account mints their token for the
 * repository.
 *
 * @param {GitImportDeps} deps - Services and host access
 * @param {z.input<typeof importSchema>} input - The account, the repository
 * and the project's settings
 * @returns {Promise<import('#services/types.d.ts').Project>} The project
 */
export const importGitProject = async (deps, input) => {
  const data = parseInput(importSchema, input, 'import');
  const account = await deps.services.git.getAccount(data.account);
  const { source, push } = await cloneUrl(deps, account, data.repo);
  const secret = await accountSecret(deps.services, account);
  if (!safeRemote(source, knownSecrets(account, secret))) {
    throw invalid('unsafe repository URL');
  }
  const repo = parseRemote(source);
  if (data.tools) {
    assertJobTools({ account, repo });
  }
  if (!repo) {
    throw invalid('Import needs a remote repository');
  }
  installationRepository(installationBase(account), repo, account.method);

  const project = await deps.services.projects.create({
    name: data.name,
    sourceKind: 'git',
    source,
    defaultBranch: data.branch ?? null,
    setupCommand: data.setupCommand ?? null,
    labels: data.labels ?? [],
    ...(push !== false && data.pushBranches === undefined
      ? { autoPush: account.id }
      : { pushBranches: data.pushBranches ?? false }),
  });

  try {
    await deps.services.git.setMapping(project.id, {
      accountId: account.id,
      profileId: data.profile ?? null,
      tools: data.tools ?? false,
    });
  } catch (error) {
    await deps.services.projects.remove(project.id);
    throw error;
  }

  return project;
};
