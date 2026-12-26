import { accountIcon, kindLabel } from '../../lib/project-sources.mjs';

/**
 * The repositories the Import dialog asks of an account at once. An account
 * that reaches more is searched on the daemon as you type; a smaller one's
 * whole list is filtered here, keystroke by keystroke.
 */
export const REPO_LIMIT = 100;

/** The chip that shows every source. */
export const ALL = 'all';

/** The chip that narrows the list to the file remotes. */
export const REMOTES = 'remotes';

/**
 * Where an account's repository listing stands.
 *
 * @typedef {object} Listing
 * @property {string} [generation] - Repository snapshot
 * @property {boolean} [restarted] - Snapshot was replaced
 * @property {boolean} loading - The first page is on its way
 * @property {boolean} searching - A search is on its way
 * @property {Error | null} error - Why the first page could not be listed
 * @property {Error | null} searchError - Why the last search on the daemon
 * failed; the first page still stands
 * @property {any[]} repos - The first page: every repository when complete
 * @property {number} total - How many the account reaches
 * @property {boolean} complete - Whether `repos` holds all of them
 * @property {{ query: string, repos: any[], generation?:string, matched: number } | null} found -
 * The daemon's matches for a search, for an account too large for one page
 */

/**
 * One choice of the Import dialog's list: a repository, a Git account that
 * takes a typed URL, or a file remote.
 *
 * @typedef {object} SourceEntry
 * @property {string} id - Unique in the list
 * @property {'repo' | 'url' | 'remote'} type - What picking it leads to
 * @property {string} source - Its chip: its account's id, or REMOTES
 * @property {string} icon - Its IntegrationIcon kind
 * @property {string} title - `owner/name`, the account or the remote
 * @property {string} via - Where it comes from, in words
 * @property {string | null} description - A line on it
 * @property {boolean | null} private - A repository's visibility
 * @property {boolean | null} canPush - Whether the account can push to it
 * @property {string | null} branch - A repository's default branch
 * @property {number | null} updatedAt - When a repository last changed
 * @property {boolean} [disabled] - A remote that cannot be used yet
 * @property {any} [account] - The Git account
 * @property {any} [repo] - The repository
 * @property {any} [remote] - The file remote
 */

/** A listing before its first answer. */
export const NO_LISTING = /** @type {Listing} */ ({
  loading: true,
  searching: false,
  error: null,
  searchError: null,
  repos: [],
  total: 0,
  complete: false,
  found: null,
});

/**
 * Whether every word of a search is in a text, case ignored, as the daemon
 * matches repositories.
 *
 * @param {string} text - What is searched
 * @param {string} query - The words
 * @returns {boolean} True for an empty search
 */
export const matches = (text, query) => {
  const haystack = text.toLowerCase();

  return query
    .toLowerCase()
    .split(/\s+/u)
    .filter(Boolean)
    .every(word => haystack.includes(word));
};

/**
 * The query that lists one page of an account's repositories, the most
 * recently changed first, so an account larger than a page shows its active
 * ones before anything is typed.
 *
 * @param {{ search?: string, refresh?: boolean }} [options] - Words to
 * match, and whether the daemon asks the host again
 * @returns {string} The query string, without its `?`
 */
export const listingQuery = ({ search = '', refresh = false } = {}) => {
  const query = new URLSearchParams({
    limit: String(REPO_LIMIT),
    sort: 'recent',
  });

  if (search.trim()) {
    query.set('search', search.trim());
  }

  if (refresh) {
    query.set('refresh', '1');
  }

  return String(query);
};

/**
 * An account's listing from the daemon's first page.
 *
 * @param {{ repos: any[], generation?:string,total: number }} body - The answer
 * @returns {Listing} The listing, complete when the page holds them all
 */
export const listingOf = body => ({
  ...NO_LISTING,
  loading: false,
  generation: body.generation,
  repos: body.repos,
  total: body.total,
  complete: body.repos.length >= body.total,
});

/**
 * Whether the daemon's matches for a search answer this one too: they do
 * when the search typed since only adds words or letters.
 *
 * @param {Listing} listing - The listing
 * @param {string} query - The search as typed now
 * @returns {boolean} True when `found` covers the search
 */
const foundCovers = (listing, query) =>
  listing.found !== null && matches(query, listing.found.query);

/**
 * Whether the list may leave out some of an account's matches: the first
 * page of a large account while nothing is typed or its search is not in,
 * or a search with more matches than one page.
 *
 * @param {Listing | undefined} listing - The listing
 * @param {string} query - The search
 * @returns {boolean} True when its count is only a lower bound
 */
export const partial = (listing, query) => {
  if (!listing || listing.loading || listing.error || listing.complete) {
    return false;
  }

  if (!query.trim() || !foundCovers(listing, query)) {
    return true;
  }

  const found = /** @type {NonNullable<Listing['found']>} */ (listing.found);

  return found.matched > found.repos.length;
};

/**
 * The repositories of an account that may match a search: all of them when
 * the listing is complete, else the daemon's matches once they are in, else
 * the first page meanwhile.
 *
 * @param {Listing} listing - The listing
 * @param {string} query - The search
 * @returns {any[]} The repositories to filter
 */
const candidates = (listing, query) =>
  !listing.complete && query.trim() && foundCovers(listing, query)
    ? (listing.found?.repos ?? [])
    : listing.repos;

/**
 * A repository as an entry of the list.
 *
 * @param {any} account - Its account
 * @param {any} repo - The repository
 * @returns {SourceEntry} The entry
 */
const repoEntry = (account, repo) => {
  const icon = accountIcon(account);

  return {
    id: `repo:${account.id}:${repo.id ?? repo.path}`,
    type: 'repo',
    source: account.id,
    icon,
    title: repo.path,
    via: `${kindLabel(icon)} · ${account.label}`,
    description: repo.description ?? null,
    private: repo.private ?? null,
    canPush: repo.canPush ?? null,
    branch: repo.defaultBranch ?? null,
    updatedAt: repo.updatedAt ?? null,
    account,
    repo,
  };
};

/**
 * A Git account that cannot list its repositories, as an entry that leads to
 * typing one's URL.
 *
 * @param {any} account - The account
 * @returns {SourceEntry} The entry
 */
const urlEntry = account => {
  const icon = accountIcon(account);

  return {
    id: `url:${account.id}`,
    type: 'url',
    source: account.id,
    icon,
    title: account.label,
    via: `${kindLabel(icon)} · ${account.host}`,
    description: `Type a repository’s URL: ${account.method === 'ssh' ? 'an SSH key reaches git only' : 'the host has no API Vespiary knows'}`,
    private: null,
    canPush: null,
    branch: null,
    updatedAt: null,
    account,
  };
};

/**
 * A file remote as an entry that leads to its folders; an SSH one needs its
 * host key pinned first.
 *
 * @param {any} remote - The remote
 * @returns {SourceEntry} The entry
 */
const remoteEntry = remote => {
  const unpinned = remote.kind !== 'smb' && !remote.hostKey;

  return {
    id: `remote:${remote.id}`,
    type: 'remote',
    source: REMOTES,
    icon: remote.kind,
    title: remote.name,
    via: `${kindLabel(remote.kind)} · ${remote.host}${remote.share ? `/${remote.share}` : ''}`,
    description: unpinned
      ? 'Pin its host key on the File remotes tab first'
      : 'Pick a folder on it',
    private: null,
    canPush: null,
    branch: null,
    updatedAt: null,
    disabled: unpinned,
    remote,
  };
};

const TYPE_RANK = { repo: 0, url: 1, remote: 2 };

/**
 * Repositories first, the most recently changed on top, then the accounts
 * that take a URL and the file remotes, by name.
 *
 * @param {SourceEntry} a - One entry
 * @param {SourceEntry} b - Another
 * @returns {number} Their order
 */
const byRecency = (a, b) =>
  TYPE_RANK[a.type] - TYPE_RANK[b.type] ||
  (b.updatedAt ?? 0) - (a.updatedAt ?? 0) ||
  a.title.localeCompare(b.title);

/**
 * An account's entries that match a search: its repositories, or itself
 * when it takes a typed URL.
 *
 * @param {any} account - The account
 * @param {Listing | undefined} listing - Its listing, if asked for
 * @param {string} query - The search
 * @returns {SourceEntry[]} The entries
 */
const accountEntries = (account, listing, query) => {
  if (!account.lists) {
    const entry = urlEntry(account);

    return matches(`${entry.title} ${entry.via}`, query) ? [entry] : [];
  }

  return candidates(listing ?? NO_LISTING, query)
    .filter(repo => matches(`${repo.path} ${repo.description ?? ''}`, query))
    .map(repo => repoEntry(account, repo));
};

/**
 * Everything the Import dialog lists for a search, across every Git account
 * and file remote, recently changed repositories first.
 *
 * @param
 * {{ accounts: any[], remotes: any[], listings: Record<string, Listing>, query: string }}
 * sources - The accounts, the remotes, each account's listing and the search
 * @returns {SourceEntry[]} The entries
 */
export const searchEntries = ({ accounts, remotes, listings, query }) =>
  [
    ...accounts.flatMap(account =>
      accountEntries(account, listings[account.id], query)
    ),
    ...remotes
      .map(remoteEntry)
      .filter(entry => matches(`${entry.title} ${entry.via}`, query)),
  ].toSorted(byRecency);

/**
 * The entries of one chip.
 *
 * @param {SourceEntry[]} entries - Every match
 * @param {string} chip - ALL, an account's id or REMOTES
 * @returns {SourceEntry[]} Its own
 */
export const entriesOf = (entries, chip) =>
  chip === ALL ? entries : entries.filter(entry => entry.source === chip);

/**
 * What the list leaves out of an account too large for one page, or null
 * when it shows every match.
 *
 * @param {any} account - The account
 * @param {Listing | undefined} listing - Its listing
 * @param {string} query - The search
 * @returns {string | null} A sentence on it
 */
export const partialNote = (account, listing, query) => {
  if (!listing || listing.loading || listing.error || listing.complete) {
    return null;
  }

  if (!query.trim()) {
    return `${account.label} reaches ${listing.total} repositories: these are the ${listing.repos.length} changed most recently. Type to search all of them.`;
  }

  if (listing.searchError && !foundCovers(listing, query)) {
    return null;
  }

  if (!foundCovers(listing, query)) {
    return `Searching the ${listing.total} repositories of ${account.label}…`;
  }

  const found = /** @type {NonNullable<Listing['found']>} */ (listing.found);

  return found.matched > found.repos.length
    ? `${account.label}: showing the first ${found.repos.length} of ${found.matched} matches. Scroll for more matches.`
    : null;
};
