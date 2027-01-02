import { forbidden } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { cutText, truncate } from '#core/text.mjs';
import { issueUrl } from '#src/githosts/adapters.mjs';

import { forgeUpdate } from './forge-update.mjs';
import { writersOf } from './forge-writers.mjs';

/**
 * @import {
 *   ForgeRequest,
 *   IssueItem,
 *   IssuePatch,
 *   IssueProvider,
 *   IssueRepository,
 *   ItemKind,
 * } from './types.d.ts'
 */
/** @typedef {{repo:IssueRepository, request:ForgeRequest, now:()=>number}} Adapter */

const plural = { issue: 'issues', pull: 'pulls', commit: 'commits', repo: '' };

/**
 * Use canonical URLs derived from the configured repository.
 * @param {IssueRepository} repo - Authorized source
 * @param {ItemKind} kind - Resource type
 * @param {string} key - Validated number or commit
 * @returns {string} The web address of the resource.
 */
export const urlFor = (repo, kind, key) => {
  const base = `https://${repo.domain}/${repo.webPath ?? repo.path}`;
  if (kind === 'issue') {
    return issueUrl(repo.host, base, key);
  }
  if (kind === 'repo') {
    return base;
  }
  const pull = { github: 'pull', gitlab: 'merge_requests', gitea: 'pulls' };
  const path = { pull: pull[repo.host], commit: 'commit' }[kind];
  return `${base}/${repo.host === 'gitlab' ? '-/' : ''}${path}/${key}`;
};

/**
 * Normalize a host's record state.
 * @param {any} data - Host response
 * @returns {IssueItem['state']} State or none for repository and commit
 */
const stateOf = data => {
  if (
    data.state === 'merged' ||
    data.merged === true ||
    data.merged_at ||
    data.pull_request?.merged_at
  ) {
    return 'merged';
  }
  if (data.state === 'open' || data.state === 'opened') {
    return 'open';
  }
  return data.state === 'closed' ? 'closed' : null;
};

/**
 * Scrub host fields before including them in a public reference.
 * @param {Adapter} adapter - Repository context
 * @param {{kind:ItemKind,key:string}} ref - Requested resource
 * @param {any} data - Host response
 * @returns {IssueItem|null} Visible record
 */
export const normalize = ({ repo, now }, { kind, key }, data) => {
  if (!data || data.confidential || data.internal === true) {
    return null;
  }
  const actual = data.pull_request ? 'pull' : kind;
  const { content, title, assignee } = textFields(data);
  return {
    ...repo,
    kind: actual,
    key,
    url: urlFor(repo, actual, key),
    title: truncate(scrubText(String(title || repo.path), Infinity), 250),
    state: stateOf(data),
    labels: labelsOf(data.labels),
    body: typeof content === 'string' ? scrubText(content, 4000) : '',
    assignee: typeof assignee === 'string' ? scrubText(assignee, 100) : null,
    comments: [],
    updatedAt: Date.parse(data.updated_at ?? '') || 0,
    refreshedAt: now(),
  };
};

/**
 * Translate common field names across all three forges.
 * @param {any} data - Host response
 * @returns {{ content: any, title: any, assignee: any }} The host fields under
 * common names.
 */
const textFields = data => {
  const content =
    data.description ?? data.body ?? data.commit?.message ?? data.message;
  const title =
    data.title ??
    data.full_name ??
    data.path_with_namespace ??
    String(content ?? '').split('\n')[0];
  const assignee = data.assignee?.login ?? data.assignee?.username;
  return { content, title, assignee };
};

/**
 * Normalize label names without exposing the rest of the host objects.
 * @param {unknown} labels - Host labels
 * @returns {string[]} Up to 30 masked label names.
 */
const labelsOf = labels =>
  Array.isArray(labels)
    ? labels
        .slice(0, 30)
        .map(label => label?.name ?? label)
        .filter(label => typeof label === 'string')
        .map(label => scrubText(label, 100))
    : [];

/**
 * Map the reference to its repository-relative endpoint.
 * @param {IssueRepository} repo - Authorized source
 * @param {ItemKind} kind - Resource type
 * @param {string} key - Validated identifier
 * @returns {string} The API path, empty for the repository itself.
 */
export const pathFor = (repo, kind, key) => {
  if (kind === 'repo') {
    return '';
  }
  if (repo.host === 'gitlab') {
    const gitlab = {
      issue: 'issues',
      pull: 'merge_requests',
      commit: 'repository/commits',
    };
    return `/${gitlab[kind]}/${key}`;
  }
  return `/${plural[kind]}/${key}`;
};

/**
 * Read a repository reference and optionally include recent comments.
 * @param {Adapter} adapter - Repository context
 * @param {ItemKind} kind - Resource type
 * @param {string} key - Validated identifier
 * @param {boolean} [comments] - Include issue discussion
 * @returns {Promise<IssueItem | null>} The normalized item, or null when the
 * reply is unusable.
 */
export const read = async (adapter, kind, key, comments = false) => {
  const { repo, request } = adapter;
  const path = pathFor(repo, kind, key);
  const data = await request(path);
  const item = normalize(adapter, { kind, key }, data);
  if (item?.kind === 'issue' && comments) {
    item.comments = await fetchComments(adapter, path, data.comments);
  }
  return item;
};

/**
 * Fetch the end of oldest-first comment lists; GitLab can sort descending.
 * @param {Adapter} adapter - Repository context
 * @param {string} path - Scoped issue endpoint
 * @param {unknown} total - Optional comment count from issue data
 * @returns {Promise<string[]>} The most recent comments.
 */
async function fetchComments({ repo, request }, path, total) {
  if (repo.host === 'gitlab') {
    const rows = await request(`${path}/notes?sort=desc&per_page=3`);
    return recentComments(rows);
  }
  const count =
    typeof total === 'number' && Number.isSafeInteger(total) ? total : 0;
  const last = Math.max(1, Math.ceil(count / 30));
  const rows = await request(
    `${path}/comments?per_page=30&limit=30&page=${last}`
  );
  if (last > 1 && Array.isArray(rows) && rows.length < 3) {
    const previous = await request(
      `${path}/comments?per_page=30&limit=30&page=${last - 1}`
    );
    return recentComments([
      ...rows,
      ...(Array.isArray(previous) ? previous : []),
    ]);
  }
  return recentComments(rows);
}

/**
 * Keep recent ordinary notes and drop confidential and system replies.
 * @param {any} rows - Host reply
 * @returns {string[]} At most three masked comments.
 */
const recentComments = rows =>
  Array.isArray(rows)
    ? rows
        .filter(
          row =>
            !row.internal &&
            !row.confidential &&
            !row.system &&
            typeof row.body === 'string'
        )
        .toSorted((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
        .slice(0, 3)
        .map(row => cutText(row.body, 500))
    : [];

/**
 * Collect a search result from each available resource listing.
 * @param {Adapter} adapter - Repository context
 * @param {string} query - Search text
 * @param {'issue'|'pull'} [kind] - Restrict result kind
 * @returns {Promise<IssueItem[]>} Matches of the requested kinds.
 */
const search = async (adapter, query, kind) => {
  const { repo, request } = adapter;
  const gitlab = repo.host === 'gitlab';
  const kinds = searchKinds(gitlab, kind);
  if (/^[1-9]\d{0,14}$/.test(query)) {
    const results = await Promise.all(
      kinds.map(item => read(adapter, item, query))
    );
    return results.filter(item => matches(item, '', kind));
  }
  if (repo.host === 'github' && query) {
    return githubSearch(adapter, query, kind);
  }
  const params = new URLSearchParams(
    gitlab
      ? { order_by: 'updated_at', sort: 'desc', per_page: '30', search: query }
      : {
          state: 'all',
          sort: 'updated',
          direction: 'desc',
          per_page: '30',
          limit: '30',
          q: query,
        }
  );
  const results = await Promise.all(
    kinds.map(async item => {
      const path = pathFor(repo, item, '').slice(0, -1);
      const rows = await request(`${path}?${params}`);
      return Array.isArray(rows)
        ? rows.flatMap(row => {
            const key = String(row.iid ?? row.number ?? '');
            if (!/^[1-9]\d{0,14}$/.test(key)) {
              return [];
            }
            const found = normalize(adapter, { kind: item, key }, row);
            return matches(found, query, kind) ? [found] : [];
          })
        : [];
    })
  );
  return results.flat();
};

/**
 * Search the whole GitHub repository by text, constrained to that repository.
 * @param {Adapter} adapter - Repository context
 * @param {string} query - Plain search terms
 * @param {'issue'|'pull'} [kind] - Restrict result kind
 * @returns {Promise<IssueItem[]>} Matching items; none when the query has no
 * searchable text.
 */
async function githubSearch(adapter, query, kind) {
  const { request, repo } = adapter;
  const text = query.replaceAll(/[^\p{L}\p{N}_. -]/gu, ' ').trim();
  if (!text) {
    return [];
  }
  const qualifier = kind ? { issue: 'is:issue', pull: 'is:pr' }[kind] : '';
  const params = new URLSearchParams({
    q: `repo:${repo.path} ${qualifier} "${text}"`,
    sort: 'updated',
    order: 'desc',
    per_page: '30',
  });
  const result = await request(`/../search/issues?${params}`);
  const rows = result?.items;
  return Array.isArray(rows)
    ? rows.flatMap(row => {
        const key = String(row.number ?? '');
        const address = URL.parse(row.repository_url ?? '');
        if (
          !/^[1-9]\d{0,14}$/.test(key) ||
          !address?.pathname.endsWith(`/repos/${repo.path}`)
        ) {
          return [];
        }
        const item = normalize(adapter, { kind: 'issue', key }, row);
        return matches(item, '', kind) ? [item] : [];
      })
    : [];
}

/**
 * GitHub and Gitea include PRs in their issue listing. GitLab has separate IDs.
 * @param {boolean} gitlab - Use distinct MR IDs
 * @param {'issue'|'pull'} [kind] - Requested kind
 * @returns {Array<'issue'|'pull'>} Kinds to query
 */
const searchKinds = (gitlab, kind) => {
  if (kind) {
    return [kind];
  }
  return gitlab ? ['issue', 'pull'] : ['issue'];
};

/**
 * Verify the normalized item matches the requested type and text.
 * @param {IssueItem|null} item - Normalized host item
 * @param {string} query - Search text
 * @param {'issue'|'pull'} [kind] - Requested kind
 * @returns {item is IssueItem} True for usable metadata
 */
const matches = (item, query, kind) =>
  item !== null &&
  (!kind || kind === item.kind) &&
  (!query ||
    item.title.toLowerCase().includes(query.toLowerCase()) ||
    item.body.toLowerCase().includes(query.toLowerCase()));

/**
 * Bind normalized operations to a single configured repository.
 * @param {IssueRepository} repo - Authorized project and account
 * @param {ForgeRequest} request - Repository-scoped HTTP
 * @param {()=>number} now - Clock
 * @returns {Omit<IssueProvider, 'listOpen'>} Repository provider, without the
 * listing that `forge-list.mjs` adds
 */
export const bindProvider = (repo, request, now) => {
  const adapter = { repo, request, now };
  return {
    repo,
    read: read.bind(null, adapter),
    hasComment: hasComment.bind(null, adapter),
    search: search.bind(null, adapter),
    writers: writersOf.bind(null, adapter),
    /**
     * Post only on a visible issue.
     * @param {string} key - Issue number
     * @param {string} body - Owner-approved content
     */
    async comment(key, body) {
      await assertIssue(adapter, key);
      const notes = repo.host === 'gitlab' ? 'notes' : 'comments';
      await request(`/issues/${key}/${notes}`, {
        method: 'POST',
        body: { body },
      });
    },
    /**
     * Update only a visible issue.
     * @param {string} key - Issue number
     * @param {IssuePatch} patch - Requested changes
     */
    async update(key, patch) {
      await assertIssue(adapter, key);
      await forgeUpdate(request, repo, key, patch);
    },
  };
};

/**
 * Refuse to mutate missing or confidential issues.
 * @param {Adapter} adapter - Repository context
 * @param {string} key - Issue number
 */
async function assertIssue(adapter, key) {
  const found = await read(adapter, 'issue', key);
  if (found?.kind !== 'issue') {
    throw forbidden('Issue is not available for updates');
  }
}

/**
 * Check every page, including comments older than the preview. An unreadable
 * page cannot establish absence, so leave the operation pending.
 * @param {Adapter} adapter - Repository context
 * @param {string} key - Issue number
 * @param {string} body - Stable job and commit message
 * @returns {Promise<boolean>} Whether the exact comment is already there.
 */
async function hasComment(adapter, key, body) {
  await assertIssue(adapter, key);
  const notes = adapter.repo.host === 'gitlab' ? 'notes' : 'comments';
  for (let page = 1; page <= 100; page++) {
    const rows = await adapter.request(
      `/issues/${key}/${notes}?per_page=30&limit=30&page=${page}`
    );
    if (!Array.isArray(rows)) {
      break;
    }
    if (rows.some(row => row.body === body)) {
      return true;
    }
    if (!rows.length) {
      return false;
    }
  }
  throw new Error('Incomplete issue discussion');
}
