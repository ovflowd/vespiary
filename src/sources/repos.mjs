import { z } from 'zod';

import { VespiaryError } from '#core/errors.mjs';
import { scrubText, secretMatcher } from '#core/scrub.mjs';
import { safeRemote } from '#git/remote.mjs';

import {
  HOST_API_TIMEOUT_MS,
  MAX_BRANCHES,
  MAX_REPOS,
  PAGE_SIZE,
} from './constants.mjs';

/** @import { BranchList, HostApi, HostRepo } from './types.d.ts' */

const ERROR_CHARS = 200;

// Hosts answer with far more than this; only these fields are read, and every
// one through zod, since a host's answer is untrusted input.
const githubRepo = z.object({
  full_name: z.string().min(1).max(300),
  default_branch: z.string().max(255).nullable().optional(),
  private: z.boolean().optional(),
  clone_url: z.string().max(2000).optional(),
  ssh_url: z.string().max(2000).optional(),
  html_url: z.string().max(2000).optional(),
  description: z.string().max(2000).nullable().optional(),
  permissions: z.object({ push: z.boolean().optional() }).optional(),
  pushed_at: z.string().max(64).nullable().optional(),
  updated_at: z.string().max(64).nullable().optional(),
});

const gitlabProject = z.object({
  id: z.number().int(),
  path_with_namespace: z.string().min(1).max(500),
  default_branch: z.string().max(255).nullable().optional(),
  visibility: z.string().max(32).optional(),
  http_url_to_repo: z.string().max(2000).optional(),
  ssh_url_to_repo: z.string().max(2000).optional(),
  web_url: z.string().max(2000).optional(),
  description: z.string().max(2000).nullable().optional(),
  last_activity_at: z.string().max(64).nullable().optional(),
});

const branch = z.object({ name: z.string().min(1).max(255) });

/**
 * Why a host refused a request: the message of its JSON error body, as
 * GitHub, GitLab and Gitea send it, else the body as it came.
 *
 * @param {string} text - The response body
 * @returns {string} The reason
 */
const hostReason = text => {
  let body;

  try {
    body = JSON.parse(text);
  } catch {
    return text;
  }

  const reason = body?.message ?? body?.error_description ?? body?.error;

  return typeof reason === 'string' && reason ? reason : text;
};

/**
 * One GET against a host's API: an Authorization header, a timeout and a
 * JSON answer. 4xx is E_INVALID, a failure to answer or 5xx E_UNAVAILABLE.
 *
 * @param {HostApi} api - fetch, the API base and the Authorization header
 * @param {string} path - The path and query under the API base
 * @returns {Promise<unknown>} The parsed body
 */
const getJson = async (api, path) => {
  const token = api.auth?.replace(/^\S+\s+/, '');
  let text;
  let response;

  try {
    response = await api.fetch(`${api.base}${path}`, {
      redirect: 'error',
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': 'vespiary',
        ...(api.auth ? { authorization: api.auth } : {}),
      },
      signal: AbortSignal.timeout(HOST_API_TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    throw new VespiaryError(
      'E_UNAVAILABLE',
      `${new URL(api.base).host} did not answer: ${scrubText(/** @type {Error} */ (error).message, ERROR_CHARS, token)}`
    );
  }

  if (!response.ok) {
    throw new VespiaryError(
      response.status >= 500 ? 'E_UNAVAILABLE' : 'E_INVALID',
      `${new URL(api.base).host} answered HTTP ${response.status}: ${scrubText(hostReason(text), ERROR_CHARS, token)}`
    );
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new VespiaryError(
      'E_UNAVAILABLE',
      `${new URL(api.base).host} did not answer JSON`
    );
  }
};

/**
 * Reads every page of a listing, up to `max` items.
 *
 * @template T
 * @param {HostApi} api - The host API
 * @param {{ path: string, schema: z.ZodType<T>, pick?: (body: any) => unknown, max: number, untilEmpty?: boolean }}
 * listing - The listing's path, which ends in `page=` for the page number,
 * the item schema, where the items are in the body, the cap, and whether a
 * short page may still have more after it
 * @returns {Promise<T[]>} The items
 */
const allPages = async (api, listing) => {
  /** @type {T[]} */
  const items = [];

  for (let page = 1; items.length < listing.max; page++) {
    const body = await getJson(api, `${listing.path}${page}`);
    const raw = listing.pick ? listing.pick(body) : body;
    const parsed = z.array(listing.schema).safeParse(raw);

    if (!parsed.success) {
      throw new VespiaryError(
        'E_UNAVAILABLE',
        `${new URL(api.base).host} answered a listing Vespiary cannot read`
      );
    }

    items.push(...parsed.data);

    // Gitea caps a page at its MAX_RESPONSE_ITEMS (50 by default) whatever
    // `limit` asks, so only an empty page ends its listing.
    if (
      parsed.data.length === 0 ||
      (!listing.untilEmpty && parsed.data.length < PAGE_SIZE)
    ) {
      break;
    }
  }

  return items.slice(0, listing.max);
};

/**
 * A host's timestamp as milliseconds since the epoch.
 *
 * @param {string | null | undefined} text - An ISO 8601 time
 * @returns {number | null} The time, or null when missing or unreadable
 */
const timeOf = text => {
  const at = Date.parse(text ?? '');

  return Number.isFinite(at) ? at : null;
};

/**
 * A GitHub or Gitea repository in the shape the import dialog shows. GitHub's
 * last push is when its code last changed; `updated_at` also moves with a
 * star or a new description, and is all Gitea has.
 *
 * @param {z.output<typeof githubRepo>} repo - The host's record
 * @returns {HostRepo} The repository
 */
const fromGithub = repo => ({
  id: repo.full_name,
  path: repo.full_name,
  defaultBranch: repo.default_branch ?? null,
  private: repo.private ?? false,
  canPush: repo.permissions?.push ?? null,
  cloneUrl: repo.clone_url ?? null,
  sshUrl: repo.ssh_url ?? null,
  webUrl: repo.html_url ?? null,
  description: repo.description ?? null,
  updatedAt: timeOf(repo.pushed_at ?? repo.updated_at),
});

/**
 * A GitLab project in the shape the import dialog shows. The listing asks
 * for Developer access, which can push. It is not a `simple` listing, which
 * would leave out `visibility`.
 *
 * @param {z.output<typeof gitlabProject>} project - GitLab's record
 * @returns {HostRepo} The repository
 */
const fromGitlab = project => ({
  id: String(project.id),
  path: project.path_with_namespace,
  defaultBranch: project.default_branch ?? null,
  private: project.visibility !== 'public',
  canPush: true,
  cloneUrl: project.http_url_to_repo ?? null,
  sshUrl: project.ssh_url_to_repo ?? null,
  webUrl: project.web_url ?? null,
  description: project.description ?? null,
  updatedAt: timeOf(project.last_activity_at),
});

/**
 * The path of each host's repository listing, without the page number:
 * GitHub tokens list what the user owns, collaborates on or reaches through
 * an organisation, an installation what the App was given, Gitea the user's
 * repositories.
 */
const REPO_PAGES = {
  github: `/user/repos?affiliation=owner,collaborator,organization_member&sort=full_name&per_page=${PAGE_SIZE}&page=`,
  'github-app': `/installation/repositories?per_page=${PAGE_SIZE}&page=`,
  gitea: `/user/repos?limit=${PAGE_SIZE}&page=`,
};

/**
 * Where an installation listing keeps its repositories.
 *
 * @param {any} body - The answer
 * @returns {unknown} The items
 */
const installationItems = body => body?.repositories;

/**
 * The path of a repository's branch listing, without the page number.
 *
 * @param {'github' | 'github-app' | 'gitlab' | 'gitea'} kind - Which API
 * @param {HostRepo} repo - The repository
 * @returns {string} The path
 */
const branchPages = (kind, repo) => {
  if (kind === 'gitlab') {
    return `/projects/${encodeURIComponent(repo.id)}/repository/branches?per_page=${PAGE_SIZE}&page=`;
  }

  const path = repo.path.split('/').map(encodeURIComponent).join('/');
  const size = kind === 'gitea' ? 'limit' : 'per_page';

  return `/repos/${path}/branches?${size}=${PAGE_SIZE}&page=`;
};

/**
 * The repositories a credential reaches. GitHub tokens list what the user
 * owns, collaborates on or reaches through an organisation; an installation
 * token what the App was given; GitLab the projects with Developer access;
 * Gitea the user's repositories.
 *
 * @param {HostApi} api - fetch, the API base and the Authorization header
 * @param {'github' | 'github-app' | 'gitlab' | 'gitea'} kind - Which API
 * @param {string[]} [credentials] - Other stored account credentials
 * @returns {Promise<HostRepo[]>} The repositories, by path
 */
export const listRepos = async (api, kind, credentials = []) => {
  let repos;

  if (kind === 'gitlab') {
    const projects = await allPages(api, {
      path: `/projects?membership=true&min_access_level=30&order_by=path&sort=asc&per_page=${PAGE_SIZE}&page=`,
      schema: gitlabProject.nullable().catch(null),
      max: MAX_REPOS,
    });
    repos = projects.map(item => item && fromGitlab(item));
  } else {
    const found = await allPages(api, {
      path: REPO_PAGES[kind],
      schema: githubRepo.nullable().catch(null),
      pick: kind === 'github-app' ? installationItems : undefined,
      max: MAX_REPOS,
      untilEmpty: kind === 'gitea',
    });
    repos = found.map(item => item && fromGithub(item));
  }

  const token = api.auth?.replace(/^\S+\s+/, '');
  const secrets = [...new Set(token ? [token, ...credentials] : credentials)];
  const origin = new URL(api.base).origin;
  const matchesLong = secretMatcher(
    secrets.filter(secret => secret.length >= 8)
  );
  const short = secrets.filter(secret => secret.length < 8);
  const matches = short.length ? secretMatcher(secrets) : matchesLong;
  const safe = repos.filter(
    /**
     * @param {HostRepo | null} repo - Null for a malformed listing entry
     * @returns {repo is HostRepo} Whether the entry can be cached
     */
    repo => {
      if (!repo) {
        return false;
      }
      for (const url of [repo.cloneUrl, repo.sshUrl, repo.webUrl]) {
        if (url !== null && !safeRemote(url, matches)) {
          return false;
        }
      }
      // A missing clone URL is built from the path.
      if (!safeRemote(`${origin}/${repo.path}.git`, matchesLong)) {
        return false;
      }
      // Match short values only as whole components in other cached fields.
      return !Object.values(repo).some(
        value =>
          typeof value === 'string' &&
          (matchesLong(value) ||
            short.some(secret => value.split(/[:/@?#&=]/).includes(secret)))
      );
    }
  );
  if (safe.length < repos.length) {
    process.emitWarning(
      `Skipped ${repos.length - safe.length} unsafe or malformed repository entries`
    );
  }
  return safe.toSorted((a, b) => a.path.localeCompare(b.path));
};

/**
 * The branches of one repository.
 *
 * @param {HostApi} api - fetch, the API base and the Authorization header
 * @param {{ kind: 'github' | 'github-app' | 'gitlab' | 'gitea', repo: HostRepo }}
 * target - Which API and the repository
 * @returns {Promise<string[]>} Branch names
 */
export const listBranches = async (api, { kind, repo }) => {
  const branches = await allPages(api, {
    path: branchPages(kind, repo),
    schema: branch,
    max: MAX_BRANCHES,
    untilEmpty: kind === 'gitea',
  });

  return branches.map(item => item.name);
};

/**
 * The branches and default branch `git ls-remote --symref <url> HEAD
 * 'refs/heads/*'` printed, for hosts without an API.
 *
 * @param {string} output - ls-remote's stdout
 * @returns {BranchList} The branches and the default
 */
export const parseLsRemote = output => {
  let defaultBranch = null;
  const branches = [];

  for (const line of output.split('\n')) {
    const symref = /^ref: refs\/heads\/(\S+)\tHEAD$/u.exec(line);

    if (symref?.[1]) {
      defaultBranch = symref[1];
      continue;
    }

    const head = /^[0-9a-f]{40,64}\trefs\/heads\/(\S+)$/u.exec(line);

    if (head?.[1] && branches.length < MAX_BRANCHES) {
      branches.push(head[1]);
    }
  }

  return { branches: branches.toSorted(), defaultBranch };
};

/**
 * Filters repositories by a search: every word must appear in the path or
 * description, case ignored. The host's search API is not used: GitHub's
 * allows 30 calls a minute.
 *
 * @param {HostRepo[]} repos - The repositories
 * @param {string} search - The words
 * @returns {HostRepo[]} The matches
 */
export const searchRepos = (repos, search) => {
  const words = search.toLowerCase().split(/\s+/u).filter(Boolean);

  if (words.length === 0) {
    return repos;
  }

  return repos.filter(repo => {
    const text = `${repo.path} ${repo.description ?? ''}`.toLowerCase();

    return words.every(word => text.includes(word));
  });
};
