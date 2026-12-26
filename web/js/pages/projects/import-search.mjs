import { FilterChips } from '../../components/filter-chips.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { Notice } from '../../components/notice.mjs';
import { PagingFooter, usePaging } from '../../components/paging.mjs';
import { SearchPicker } from '../../components/search-picker.mjs';
import { SkeletonRow, SkeletonText } from '../../components/skeleton.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { SEARCH_DEBOUNCE_MS } from '../../lib/constants.mjs';
import { ago } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { accountIcon } from '../../lib/project-sources.mjs';
import { href } from '../../lib/router.mjs';
import { useDebounced } from '../../lib/use-poll.mjs';
import {
  ALL,
  entriesOf,
  partial,
  partialNote,
  REMOTES,
  searchEntries,
} from './import-sources.mjs';

/** @import { ComponentChildren } from 'preact' */
/** @import { Markup } from '../../types.d.ts' */
/** @import { FilterChip } from '../../components/filter-chips.mjs' */
/** @import { Listing, SourceEntry } from './import-sources.mjs' */
/** @import { ImportSources } from './use-listings.mjs' */

const GIT_SECTION = '/integrations/git';

/**
 * When a repository last changed and the branch jobs start from.
 *
 * @param {SourceEntry} entry - A repository
 * @returns {string} `main · updated 3 days ago`
 */
const repoLine = entry =>
  [
    entry.branch ?? 'no default branch',
    entry.updatedAt ? `updated ${ago(entry.updatedAt)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

/**
 * One entry of the list: its source's icon, its name, visibility and access,
 * its description, and where it comes from with its branch and last change.
 *
 * @param {{ entry: SourceEntry }} props - The entry
 * @returns {Markup} The option's content
 */
export const ResultOption = ({ entry }) =>
  html`<span class="source-result">
    <${IntegrationIcon} kind=${entry.icon} size="small" />
    <span class="source-result-main">
      <span class="source-result-title">
        <strong>${entry.title}</strong>
        ${entry.private === null ? null : html`<${Badge} plain=${true}>${entry.private ? 'Private' : 'Public'}<//>`}
        ${entry.canPush === false ? html`<${Badge} plain=${true} tone="warn">Read only<//>` : null}
      </span>
      ${entry.description ? html`<span class="muted small truncate">${entry.description}</span>` : null}
    </span>
    <span class="source-result-meta muted small">
      <span>${entry.via}</span>
      ${entry.type === 'repo' ? html`<span>${repoLine(entry)}</span>` : null}
    </span>
  </span>`;

/**
 * What follows a chip's name: a placeholder while its account lists, nothing
 * but the failure for screen readers when it failed, else its matches,
 * `100+` when the account has more than the list holds.
 *
 * @param {Listing | undefined} listing - The account's listing, if any
 * @param {number} count - Its entries that match
 * @param {boolean} [more] - Whether the source has more matches than listed
 * @returns {Markup} The detail
 */
const chipDetail = (listing, count, more = false) => {
  if (listing?.loading || listing?.searching) {
    return html`<${SkeletonText} count=${1} label="Searching account" />`;
  }

  if (listing?.error) {
    return html`<span class="sr-only">, failed</span>`;
  }

  return more
    ? html`<span class="chip-count" aria-hidden="true">${count}+</span
        ><span class="sr-only">, more than ${count}</span>`
    : html`<span class="chip-count">${count}</span>`;
};

/**
 * The chips over the list: all, each Git account with its icon, and the file
 * remotes.
 *
 * @param
 * {{ accounts: any[], remotes: any[], listings: Record<string, Listing>, entries: SourceEntry[], query: string }}
 * sources - The accounts, the remotes, their listings, every match and the
 * search
 * @returns {FilterChip[]} The chips
 */
const sourceChips = ({ accounts, remotes, listings, entries, query }) => [
  {
    value: ALL,
    label: 'All',
    detail: chipDetail(
      undefined,
      entries.length,
      accounts.some(account => partial(listings[account.id], query))
    ),
  },
  ...accounts.map(account => ({
    value: account.id,
    label: account.label,
    icon: html`<${IntegrationIcon} kind=${accountIcon(account)} />`,
    detail: chipDetail(
      listings[account.id],
      entriesOf(entries, account.id).length,
      partial(listings[account.id], query)
    ),
    danger: Boolean(listings[account.id]?.error),
  })),
  ...(remotes.length > 0
    ? [
        {
          value: REMOTES,
          label: 'File remotes',
          detail: chipDetail(undefined, entriesOf(entries, REMOTES).length),
        },
      ]
    : []),
];

/**
 * Each account that could not list its repositories, with why, a way to fix
 * its credential and a retry; each whose search failed, with a retry of the
 * search; and what the list leaves out of an account too large for one page.
 *
 * @param
 * {{ accounts: any[], listings: Record<string, Listing>, query: string, retry: (account: any) => void }}
 * props - The accounts, their listings, the search and the retry
 * @returns {Markup} The notices
 */
const ListingNotes = ({ accounts, listings, query, retry }) =>
  accounts.map(account => {
    const listing = listings[account.id];

    if (listing?.restarted && !listing.error && !listing.searchError) {
      return html`<p role="status">
        ${account.label} repositories changed. The listing restarted at the top.
      </p>`;
    }
    if (listing?.error) {
      return html`<${Notice}
        tone="danger"
        title=${`${account.label} could not list its repositories`}
      >
        <p>${listing.error.message}</p>
        <div class="row control-row">
          <a class="button small" href=${href(GIT_SECTION)}
            ><${Icon} name="integrations" />Fix in Integrations</a
          >
          <button type="button" class="small" onClick=${() => retry(account)}>
            <${Icon} name="refresh" />Try again
          </button>
        </div>
      <//>`;
    }

    if (listing?.searchError) {
      return html`<${Notice}
        tone="warn"
        title=${`${account.label} could not be searched`}
      >
        <p>${listing.searchError.message}</p>
        <p>
          The list shows its ${listing.repos.length} most recently changed
          repositories instead.
        </p>
        <button type="button" class="small" onClick=${() => retry(account)}>
          <${Icon} name="refresh" />Search again
        </button>
      <//>`;
    }

    const note = partialNote(account, listing, query);

    return note ? html`<p class="muted small">${note}</p>` : null;
  });

/**
 * The list's empty state: nothing matches the search, or the chip's source
 * has nothing yet.
 *
 * @param {{ query: string }} props - The search
 * @returns {Markup} The empty state
 */
const NoMatches = ({ query }) =>
  html`<${Empty}
    title=${query.trim() ? `Nothing matches “${query.trim()}”` : 'Nothing to import here yet'}
  >
    Missing a repository? Give the account’s token or the GitHub App’s
    installation access to it, then refresh.
  <//>`;

/**
 * With nothing connected: where to connect a Git account or add a file
 * remote.
 *
 * @returns {Markup} The empty state
 */
const NothingConnected = () =>
  html`<${Empty} title="No Git account or file remote yet">
    Connect a GitHub, GitLab, Gitea or Forgejo account, or add an SFTP, SCP or
    Samba remote, in
    <a href=${href('/integrations/installed')}>Integrations</a>, then import
    from it here. You can also type a Git URL or local folder.
  <//>`;

/**
 * Continues one visible account at a time, preserving its search order.
 * @param {ImportSources} sources - Account snapshots
 * @param {string} chip - Selected source
 * @param {string} query - Current search
 * @returns {ComponentChildren} Paging control inside the scrollable picker
 */
const useRepoFooter = (sources, chip, query) => {
  const search = query.trim();
  const target = Object.entries(sources.listings).find(
    ([id, list]) =>
      (chip === ALL || id === chip) &&
      !list.searching &&
      !list.searchError &&
      (!search || list.found?.query === search) &&
      partial(list, search)
  );
  const list = target?.[1];
  const after = (search ? list?.found?.repos : list?.repos)?.at(-1)?.path;
  const paging = usePaging(
    JSON.stringify([chip, search, target?.[0]]),
    after ?? null,
    (cursor, signal) => sources.more(target?.[0] ?? '', search, cursor, signal)
  );
  return target ? html`<${PagingFooter} paging=${paging} />` : null;
};

/**
 * The search box, the chips and the list.
 *
 * @param
 * {{ sources: ImportSources, query: string, setQuery: (query: string) => void, chip: string, setChip: (chip: string) => void, onPick: (entry: SourceEntry) => void }}
 * props - The sources, the search, the chip and what picking an entry does
 * @returns {Markup} The search
 */
const Search = ({ sources, query, setQuery, chip, setChip, onPick }) => {
  /** @type {any[]} */
  const accounts = sources.accounts.data?.accounts ?? [];
  /** @type {any[]} */
  const remotes = sources.remotes.data?.remotes ?? [];
  const { listings } = sources;
  const entries = searchEntries({ accounts, remotes, listings, query });
  const shown = entriesOf(entries, chip);
  const footer = useRepoFooter(sources, chip, query);
  const failed = sources.accounts.error ?? sources.remotes.error;
  // Announced once the typing pauses, not on every keystroke.
  const count = useDebounced(shown.length, SEARCH_DEBOUNCE_MS);

  if (!failed && accounts.length === 0 && remotes.length === 0) {
    return html`<${NothingConnected} />`;
  }

  return html`<${SearchPicker}
      label="Search repositories and file remotes"
      placeholder="owner/name, or a remote"
      hint="Up and down move through the results, Enter picks one."
      query=${query}
      onQuery=${setQuery}
      options=${shown}
      footer=${footer}
      listLabel="Repositories and file remotes"
      renderOption=${(/** @type {SourceEntry} */ entry) => html`<${ResultOption} entry=${entry} />`}
      onPick=${onPick}
      empty=${html`<${NoMatches} query=${query} />`}
      autofocus=${true}
    >
      <${FilterChips}
        label="Sources"
        value=${chip}
        onChange=${setChip}
        chips=${sourceChips({ accounts, remotes, listings, entries, query })}
      />
      ${accounts.length === 0 ? html`<p class="muted small">No Git account is connected. <a href=${href(GIT_SECTION)}>Connect one in Integrations</a> to search its repositories.</p>` : null}
      <${ListingNotes}
        accounts=${accounts}
        listings=${listings}
        query=${query}
        retry=${sources.retry}
      />
    <//>
    <p class="sr-only" role="status">
      ${count === 1 ? '1 match' : `${count} matches`}
    </p>`;
};

/**
 * Step 1 of Import project, as hosted platforms do it: one search over the
 * repositories of every connected Git account and the file remotes, each
 * account listing on its own. Picking a repository goes to its settings, an
 * account that cannot list to typing a URL, and a remote to its folders.
 *
 * @param
 * {{ sources: ImportSources, query: string, setQuery: (query: string) => void, chip: string, setChip: (chip: string) => void, onPick: (entry: SourceEntry) => void, onManual: () => void, onCancel: () => void }}
 * props - The sources, the search and its chip, and what picking an entry,
 * the manual option and Cancel do
 * @returns {Markup} The step
 */
export const ImportSearch = ({ sources, onManual, onCancel, ...search }) =>
  html`<div class="stack">
    <${ErrorNotice}
      error=${sources.accounts.error ?? sources.remotes.error}
      retry=${() => {
        void sources.accounts.reload();
        void sources.remotes.reload();
      }}
    />
    <${Loaded}
      skeleton=${html`<${SkeletonRow} />`}
      loading=${sources.accounts.loading || sources.remotes.loading}
      empty=${false}
    >
      <${Search} sources=${sources} ...${search} />
    <//>
    <div class="row between">
      <button type="button" class="small" onClick=${onManual}>
        Type a Git URL or local folder
      </button>
      <div class="row control-row">
        <button type="button" onClick=${sources.refresh}>
          <${Icon} name="refresh" />Refresh
        </button>
        <button type="button" onClick=${onCancel}>Cancel</button>
      </div>
    </div>
  </div>`;
