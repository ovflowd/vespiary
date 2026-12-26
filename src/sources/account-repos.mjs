import { createHash } from 'node:crypto';

import { invalid } from '#core/errors.mjs';
import { accountSecret, httpsToken } from '#git/credentials.mjs';
import { apiBase, authHeader } from '#git/hosts.mjs';
import { accountView } from '#git/job-tools.mjs';
import { knownSecrets } from '#git/known-secrets.mjs';

import { appRepos } from './app-repos.mjs';
import { REPO_CACHE_MS } from './constants.mjs';
import { listRepos, searchRepos } from './repos.mjs';

/** @import { GitImportDeps, HostRepo } from './types.d.ts' */
/** @import { GitAccountRecord } from '#git/types.d.ts' */

// Ignore legacy listings cached before clone credentials were rejected.
const REPOS_KEY = 'repos-v3';

/**
 * Which repository API an account lists with, or null when it has none: SSH
 * keys reach git only, and generic hosts have no API.
 *
 * @param {GitAccountRecord} account - The account
 * @returns {'github' | 'github-app' | 'gitlab' | 'gitea' | null} The API
 */
export const listingKind = account => {
  if (account.method === 'ssh' || account.hostType === 'generic') {
    return null;
  }

  if (account.method === 'github-app') {
    return 'github-app';
  }

  return account.hostType;
};

/**
 * Lists an account's repositories from its host.
 *
 * @param {GitImportDeps} deps - Services and host access
 * @param {GitAccountRecord} account - The account
 * @returns {Promise<HostRepo[]>} The repositories
 */
const fetchRepos = async (deps, account) => {
  const kind = listingKind(account);

  if (!kind) {
    throw invalid(
      `${account.label} cannot list repositories (${account.method === 'ssh' ? 'an SSH key reaches git only' : 'the host has no API Vespiary knows'}): type the repository's URL`
    );
  }

  if (kind === 'github-app') {
    return appRepos(deps, account);
  }

  const { token, apiHost } = await httpsToken(deps, account);
  const secret = await accountSecret(deps.services, account);

  return listRepos(
    {
      fetch: apiHost.fetch,
      base: /** @type {string} */ (apiBase(account)),
      auth: authHeader(account, token),
    },
    kind,
    knownSecrets(account, secret)
  );
};

/**
 * The Git accounts a project can be imported from, without secrets.
 *
 * @param {GitImportDeps} deps - Services
 * @returns {Promise<unknown[]>} Each account, whether it lists repositories,
 * and what gh or glab its projects' jobs can get
 */
export const gitSources = async deps => {
  const accounts = await deps.services.git.listAccounts();

  return accounts.map(account => ({
    ...accountView(account),
    lists: listingKind(account) !== null,
  }));
};

/**
 * The most recently changed repository first; those the host gives no time
 * for last, by path.
 *
 * @param {HostRepo} a - One repository
 * @param {HostRepo} b - Another
 * @returns {number} Their order
 */
const byRecency = (a, b) =>
  (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.path.localeCompare(b.path);

/**
 * @param {HostRepo[]} matches - Sorted matches in the current snapshot
 * @param {string} generation - Current generation
 * @param {{after?:string,generation?:string}} query - Continuation
 * @returns {{ start: number; restarted: boolean; }} Whether to replace prior pages and where this page starts
 */
const repoPosition = (matches, generation, query) => {
  const index = query.after
    ? matches.findIndex(repo => repo.path === query.after)
    : -1;
  const restarted = Boolean(
    query.after && (index < 0 || query.generation !== generation)
  );
  const start = restarted ? 0 : index + 1;

  return { start, restarted };
};

/**
 * The repositories a Git account's credential reaches, cached ten minutes
 * per account. Search filters the cached list, and a limit keeps a large
 * account's answer small: the dashboard asks for its most recently changed
 * repositories, and searches here when the account reaches more.
 *
 * @param {GitImportDeps} deps - Services and host access
 * @param {string} idOrLabel - The account
 * @param
 * {{ search?: string, refresh?: boolean, limit?: number, after?:string,generation?:string,sort?: 'path' | 'recent' }}
 * [query] - Words to match, whether to ask the host again, the most matches
 * to return, and their order: by path, or most recently changed first
 * @returns
 * {Promise<{ repos: HostRepo[], matched: number, total: number, fetchedAt: number, generation:string,restarted:boolean }>}
 * The matches in that order, up to the limit, how many matched, how many the
 * account reaches and when they were listed
 */
export const accountRepos = async (deps, idOrLabel, query = {}) => {
  const account = await deps.services.git.getAccount(idOrLabel);
  let cached = null;

  if (!query.refresh) {
    cached = await deps.services.integrationCache.get(account.id, REPOS_KEY);
  }

  let repos = /** @type {HostRepo[] | null} */ (cached?.body ?? null);
  let fetchedAt = cached?.fetchedAt ?? 0;

  if (!repos || deps.host.now() - fetchedAt > REPO_CACHE_MS) {
    repos = await fetchRepos(deps, account);
    fetchedAt = await deps.services.integrationCache.put(
      account.id,
      REPOS_KEY,
      { body: repos }
    );
  }

  let matches = searchRepos(repos, query.search ?? '');

  if (query.sort === 'recent') {
    matches = matches.toSorted(byRecency);
  }

  const generation = createHash('sha256')
    .update(
      JSON.stringify([
        account.id,
        fetchedAt,
        query.search ?? '',
        query.sort ?? 'path',
        matches.map(repo => repo.path),
      ])
    )
    .digest('base64url');
  const { start, restarted } = repoPosition(matches, generation, query);

  return {
    generation,
    restarted,
    repos: matches.slice(start, query.limit ? start + query.limit : undefined),
    matched: matches.length,
    total: repos.length,
    fetchedAt,
  };
};

/**
 * Finds a repository in the account's listing by path or id.
 *
 * @param {GitImportDeps} deps - Services and host access
 * @param {string} account - The account
 * @param {string} repo - `owner/repo` or GitLab's id
 * @param {boolean} [refresh] - Query the host before choosing push defaults
 * @returns {Promise<HostRepo>} The repository
 */
export const findRepo = async (deps, account, repo, refresh = false) => {
  const { repos } = await accountRepos(deps, account, { refresh });
  const found = repos.find(item => item.path === repo || item.id === repo);

  if (!found) {
    throw invalid(
      `${account} does not reach ${repo}; refresh the listing, or grant the credential access to it`
    );
  }

  return found;
};
