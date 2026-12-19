import { createHash } from 'node:crypto';

import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';
import { accountSecret, httpsToken, httpsUsername } from '#git/credentials.mjs';
import { apiBase, authHeader } from '#git/hosts.mjs';
import { expectOk, hostRequest } from '#git/http.mjs';
import { accountView, assertJobTools } from '#git/job-tools.mjs';
import { knownSecrets } from '#git/known-secrets.mjs';
import {
  appJwt,
  mintedToken,
  mintInstallationToken,
  revokeInstallationToken,
} from '#git/minting.mjs';
import { parseRemote, safeRemote } from '#git/remote.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { parseInput } from '#services/utils.mjs';

import {
  LS_REMOTE_TIMEOUT_MS,
  PAGE_SIZE,
  REPO_CACHE_MS,
} from './constants.mjs';
import {
  listBranches,
  listRepos,
  parseLsRemote,
  searchRepos,
} from './repos.mjs';

/** @import { GitAccountRecord, HostDeps, Transport } from '#git/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { BranchList, HostRepo } from './types.d.ts' */

/**
 * @typedef {object} GitImportDeps
 * @property {Services} services - The services
 * @property {HostDeps} host - fetch, the clock and the git binary
 * @property {string} home - VESPIARY_HOME, for credential helpers
 */

// Ignore legacy listings cached before clone credentials were rejected.
const REPOS_KEY = 'repos-v3';
// Each installation costs a token mint and its own listing.
const MAX_INSTALLATIONS = 200;

const installations = z.array(z.object({ id: z.number().int() }));

/**
 * Which repository API an account lists with, or null when it has none: SSH
 * keys reach git only, and generic hosts have no API.
 *
 * @param {GitAccountRecord} account - The account
 * @returns {'github' | 'github-app' | 'gitlab' | 'gitea' | null} The API
 */
const listingKind = account => {
  if (account.method === 'ssh' || account.hostType === 'generic') {
    return null;
  }

  if (account.method === 'github-app') {
    return 'github-app';
  }

  return account.hostType;
};

/**
 * Every repository each of a GitHub App's installations was given. Each
 * installation's token is minted for listing only and revoked right after.
 *
 * @param {GitImportDeps} deps - Services and host access
 * @param {GitAccountRecord} account - A `github-app` account
 * @returns {Promise<HostRepo[]>} The repositories
 */
const appRepos = async (deps, account) => {
  const apiUrl = /** @type {string} */ (apiBase(account));
  const privateKey = await accountSecret(deps.services, account);
  const jwt = appJwt(String(account.appId), privateKey, deps.host.now());
  /** @type {{ id: number }[]} */
  const every = [];

  for (let page = 1; every.length < MAX_INSTALLATIONS; page++) {
    const found = await hostRequest(
      deps.host.fetch,
      `${apiUrl}/app/installations?per_page=${PAGE_SIZE}&page=${page}`,
      { token: jwt }
    );
    const listed = installations.safeParse(
      expectOk(found, 'list the App installations').body
    );
    const some = listed.success ? listed.data : [];
    every.push(...some);

    if (some.length < PAGE_SIZE) {
      break;
    }
  }

  /** @type {HostRepo[]} */
  const repos = [];

  for (const installation of every.slice(0, MAX_INSTALLATIONS)) {
    const minted = await hostRequest(
      deps.host.fetch,
      `${apiUrl}/app/installations/${installation.id}/access_tokens`,
      {
        method: 'POST',
        token: jwt,
        body: { permissions: { metadata: 'read' } },
      }
    );
    const token = mintedToken(
      expectOk(minted, 'mint a listing token').body?.token,
      jwt
    );

    try {
      const some = await listRepos(
        { fetch: deps.host.fetch, base: apiUrl, auth: `Bearer ${token}` },
        'github-app'
      );
      repos.push(...some);
    } finally {
      await revokeInstallationToken(deps.host, apiUrl, token);
    }
  }

  return repos.toSorted((a, b) => a.path.localeCompare(b.path));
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
 * @returns Whether to replace prior pages and where this page starts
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
 * The credential the account gives git, for `git ls-remote`.
 *
 * @param {import('#git/credentials.mjs').CredentialDeps} deps - Services and host access
 * @param {GitAccountRecord} account - The account
 * @param {{ host: string, path: string }} repo - The repository
 * @returns {Promise<{transport: Transport, checkCurrent?:()=>Promise<void>}>} The credential
 */
export const transportFor = async (deps, account, repo) => {
  if (account.method === 'ssh') {
    const privateKey = await accountSecret(deps.services, account);

    return { transport: { kind: 'ssh', host: repo.host, privateKey } };
  }

  const token = await httpsToken(deps, account, { repo: repo.path });

  return {
    checkCurrent: token.checkCurrent,
    transport: {
      kind: 'https',
      host: repo.host,
      username: httpsUsername(account),
      password: token.token,
      expiresAt: token.expiresAt,
    },
  };
};

/**
 * The branches of a repository typed by URL, with git itself and the
 * account's credential: for SSH keys and hosts without an API, and as the
 * connection test of every Git host.
 *
 * @param {GitImportDeps} deps - Services, host access and the home
 * @param {GitAccountRecord} account - The account
 * @param {string} url - The repository's URL
 * @returns {Promise<BranchList>} The branches and the default
 */
const lsRemoteBranches = async (deps, account, url) => {
  const secret = await accountSecret(deps.services, account);
  if (!safeRemote(url, knownSecrets(account, secret))) {
    throw invalid('unsafe repository URL');
  }
  const repo = parseRemote(url);

  if (!repo) {
    throw invalid(`${scrubText(url)} is not a git URL Vespiary can reach`);
  }

  if (repo.host !== account.host) {
    throw invalid(
      `${scrubText(url)} is not on ${account.host}, ${account.label}'s host`
    );
  }

  const { transport, checkCurrent } = await transportFor(deps, account, repo);
  const prepared = await prepareTransport(deps.home, transport);

  try {
    await checkCurrent?.();
    const result = await runCommand(
      deps.host.git ?? 'git',
      ['ls-remote', '--symref', '--', url, 'HEAD', 'refs/heads/*'],
      {
        env: {
          ...minimalEnv(process.env),
          GIT_TERMINAL_PROMPT: '0',
          ...prepared.env,
        },
        timeoutMs: LS_REMOTE_TIMEOUT_MS,
      }
    );

    if (result.code !== 0) {
      throw invalid(
        `git could not read ${scrubText(url)} with ${account.label}: ${scrubText((result.error ?? result.stderr).trim(), 300, transport?.kind === 'https' ? transport.password : null)}`
      );
    }

    return parseLsRemote(result.stdout);
  } finally {
    await prepared.dispose();
  }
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
const findRepo = async (deps, account, repo, refresh = false) => {
  const { repos } = await accountRepos(deps, account, { refresh });
  const found = repos.find(item => item.path === repo || item.id === repo);

  if (!found) {
    throw invalid(
      `${account} does not reach ${repo}; refresh the listing, or grant the credential access to it`
    );
  }

  return found;
};

/**
 * A repository's branches and default branch: from the host's API when the
 * account lists repositories, else with `git ls-remote` on the URL given.
 *
 * @param {GitImportDeps} deps - Services, host access and the home
 * @param {string} idOrLabel - The account
 * @param {string} repo - `owner/repo`, GitLab's id, or a URL
 * @returns {Promise<BranchList>} The branches and the default
 */
export const repoBranches = async (deps, idOrLabel, repo) => {
  const account = await deps.services.git.getAccount(idOrLabel);
  const kind = listingKind(account);

  if (!kind || repo.includes(':')) {
    return lsRemoteBranches(deps, account, repo);
  }

  const found = await findRepo(deps, account.id, repo);
  let api;
  /** @type {(() => Promise<void>) | null} */
  let release = null;

  if (kind === 'github-app') {
    const apiUrl = /** @type {string} */ (apiBase(account));
    const privateKey = await accountSecret(deps.services, account);
    const minted = await mintInstallationToken(
      deps.host,
      { apiUrl, appId: String(account.appId), privateKey },
      { path: found.path, permissions: { metadata: 'read' } }
    );
    api = {
      fetch: deps.host.fetch,
      base: apiUrl,
      auth: `Bearer ${minted.token}`,
    };
    /**
     * Revokes the token minted for this listing.
     *
     * @returns {Promise<void>}
     */
    release = () => revokeInstallationToken(deps.host, apiUrl, minted.token);
  } else {
    const { token, apiHost } = await httpsToken(deps, account);
    api = {
      fetch: apiHost.fetch,
      base: /** @type {string} */ (apiBase(account)),
      auth: authHeader(account, token),
    };
  }

  try {
    const branches = await listBranches(api, { kind, repo: found });

    return { branches, defaultBranch: found.defaultBranch };
  } finally {
    await release?.();
  }
};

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
  if (data.tools) {
    assertJobTools({ account, repo: parseRemote(source) });
  }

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
