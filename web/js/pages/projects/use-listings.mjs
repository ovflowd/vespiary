import { useEffect, useMemo, useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { SEARCH_DEBOUNCE_MS } from '../../lib/constants.mjs';
import { useDebounced } from '../../lib/use-poll.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { listingOf, listingQuery, NO_LISTING } from './import-sources.mjs';

/** @import { Resource } from '../../types.d.ts' */
/** @import { Listing } from './import-sources.mjs' */

/**
 * What the Import dialog searches, as `useImportSources` keeps it.
 *
 * @typedef {object} ImportSources
 * @property {Resource<any>} accounts - GET /sources/git
 * @property {Resource<any>} remotes - GET /sources/remotes
 * @property {Record<string, Listing>} listings - Each listing account's
 * repositories, by account id
 * @property {(account: any) => void} retry - Lists an account again
 * @property {(id:string,query:string,after:string,signal:AbortSignal)=>Promise<number>} more - Continue a repository listing
 * @property {() => void} refresh - Has the daemon ask every host again
 */

/**
 * Whether a request was given up on, which is no failure to show.
 *
 * @param {AbortSignal} signal - The request's signal
 * @param {unknown} error - What it threw
 * @returns {boolean} True for an abort
 */
const aborted = (signal, error) =>
  signal.aborted ||
  (error instanceof DOMException && error.name === 'AbortError');

/**
 * The accounts whose first page holds only part of their repositories, which
 * a search asks the daemon about. A failed search leaves an account here, so
 * the next one tries again.
 *
 * @param {any[]} accounts - The accounts
 * @param {Record<string, Listing>} listings - Their listings
 * @returns {any[]} The accounts to search on the daemon
 */
export const largeAccounts = (accounts, listings) =>
  accounts.filter(account => {
    const listing = listings[account.id];

    return listing && !listing.loading && !listing.error && !listing.complete;
  });

/**
 * How the listings ask the daemon, and what hears of every change.
 *
 * @typedef {object} ListingsIo
 * @property {(path: string, options: { signal: AbortSignal }) => Promise<any>}
 * get - GET a daemon path
 * @property {(listings: Record<string, Listing>) => void} onChange - Hears
 * the listings after every change
 */

/**
 * The listings of every account and the requests that fill them, apart from
 * Preact so they can be tested: each account lists on its own, so a slow or
 * failing host holds up no other; a new search gives up the last one, whose
 * placeholders clear; and a failed search stays apart from a failed listing.
 */
export class Listings {
  /** @type {Record<string, Listing>} */
  #listings = {};
  #listing = new AbortController();
  #searching = new AbortController();
  #query = '';
  /** @type {ListingsIo} */
  #io;

  /** @param {ListingsIo} io - How to ask the daemon, and who to tell */
  constructor(io) {
    this.#io = io;
  }

  /** @returns {Record<string, Listing>} Each account's listing, by id */
  get current() {
    return this.#listings;
  }

  /**
   * Changes an account's listing and tells the listener.
   *
   * @param {string} id - The account's id
   * @param {Partial<Listing>} change - What changes
   */
  #update(id, change) {
    this.#listings = {
      ...this.#listings,
      [id]: { ...NO_LISTING, ...this.#listings[id], ...change },
    };
    this.#io.onChange(this.#listings);
  }

  /**
   * Asks the daemon for one page of an account's repositories.
   *
   * @param {any} account - The account
   * @param {{ search?: string, refresh?: boolean }} options - The search and
   * whether the daemon asks the host again
   * @param {AbortSignal} signal - What gives it up
   * @returns {Promise<any>} The answer
   */
  #page(account, options, signal) {
    return this.#io.get(
      `/sources/git/${encodeURIComponent(account.id)}/repos?${listingQuery(options)}`,
      { signal }
    );
  }

  /**
   * Lists the first page of an account's repositories.
   *
   * @param {any} account - The account
   * @param {boolean} refresh - Whether the daemon asks the host again
   * @param {AbortSignal} signal - What gives it up
   * @returns {Promise<void>}
   */
  async #fetchPage(account, refresh, signal) {
    this.#update(account.id, { loading: true, error: null });

    try {
      const body = await this.#page(account, { refresh }, signal);
      if (!signal.aborted) {
        this.#update(account.id, listingOf(body));
      }
    } catch (error) {
      if (!aborted(signal, error)) {
        this.#update(account.id, {
          loading: false,
          searching: false,
          error: /** @type {Error} */ (error),
        });
      }
    }
  }

  /**
   * Searches an account's repositories on the daemon. A failure is the
   * search's alone: the first page stands, and the next search tries again.
   *
   * @param {any} account - The account
   * @param {string} search - The words
   * @param {AbortSignal} signal - What gives it up
   * @returns {Promise<void>}
   */
  async #fetchSearch(account, search, signal) {
    this.#update(account.id, { searching: true, searchError: null });

    try {
      const body = await this.#page(account, { search }, signal);
      if (!signal.aborted) {
        this.#update(account.id, {
          searching: false,
          found: {
            generation: body.generation,
            query: search,
            repos: body.repos,
            matched: body.matched,
          },
        });
      }
    } catch (error) {
      if (!aborted(signal, error)) {
        this.#update(account.id, {
          searching: false,
          searchError: /** @type {Error} */ (error),
        });
      }
    }
  }

  /**
   * Lists the first page of each account, giving up the last listing.
   *
   * @param {any[]} accounts - The accounts
   * @param {boolean} [refresh] - Whether the daemon asks the hosts again
   */
  list(accounts, refresh = false) {
    this.#listing.abort();
    this.#listing = new AbortController();
    for (const account of accounts) {
      void this.#fetchPage(account, refresh, this.#listing.signal);
    }
  }

  /**
   * Searches the large accounts on the daemon, giving up the last search;
   * an empty search only gives it up.
   *
   * @param {any[]} accounts - The accounts too large for one page
   * @param {string} query - The words
   */
  search(accounts, query) {
    this.#searching.abort();
    this.#searching = new AbortController();
    this.#query = query;
    const targets = query ? accounts : [];
    const ids = new Set(targets.map(account => account.id));
    // A search given up answers nothing: clear its pending state here.
    for (const [id, listing] of Object.entries(this.#listings)) {
      if (!ids.has(id) && (listing.searching || listing.searchError)) {
        this.#update(id, { searching: false, searchError: null });
      }
    }

    for (const account of targets) {
      void this.#fetchSearch(account, query, this.#searching.signal);
    }
  }

  /**
   * Tries an account again: its search when only that failed, else its
   * first page.
   *
   * @param {any} account - The account
   */
  retry(account) {
    const listing = this.#listings[account.id];

    if (listing?.searchError && !listing.error && this.#query) {
      void this.#fetchSearch(account, this.#query, this.#searching.signal);

      return;
    }

    void this.#fetchPage(account, false, this.#listing.signal);
  }

  /**
   * Continues only the snapshot that supplied the cursor.
   * @param {string} id - Git account
   * @param {string} query - Applied search
   * @param {string} after - Last repository path
   * @param {AbortSignal} signal - Cancellation
   * @returns {Promise<number>} Number appended
   */
  async more(id, query, after, signal) {
    const listing = this.#listings[id];
    if (!listing) {
      return 0;
    }
    const snapshot = query ? listing.found : listing;
    const generation = snapshot?.generation;
    const body = await this.#io.get(
      `/sources/git/${encodeURIComponent(id)}/repos?${listingQuery({ search: query })}&after=${encodeURIComponent(after)}${generation ? `&generation=${generation}` : ''}`,
      { signal }
    );
    if (signal.aborted || this.#listings[id] !== listing) {
      return 0;
    }
    const prior = snapshot?.repos;
    const repos = body.restarted
      ? body.repos
      : [...(prior ?? []), ...body.repos];
    const restarted = Boolean(body.restarted);
    this.#update(
      id,
      query
        ? {
            restarted,
            found: {
              generation: body.generation,
              query,
              repos,
              matched: body.matched,
            },
          }
        : {
            repos,
            generation: body.generation,
            restarted,
            total: body.total,
            complete: repos.length >= body.total,
          }
    );
    return body.repos.length;
  }

  /** Gives up every request. */
  close() {
    this.#listing.abort();
    this.#searching.abort();
  }
}

/**
 * Each account's repositories, every account on its own. An account too
 * large for one page is searched on the daemon once the typing pauses.
 *
 * @param {any[]} accounts - The Git accounts that list repositories
 * @param {string} query - The search as typed
 * @returns
 * {{ listings: Record<string, Listing>, more:ImportSources['more'], retry: (account: any) => void, refresh: () => void }}
 * The listings, and how to list one or all of them again
 */
const useListings = (accounts, query) => {
  const [listings, setListings] = useState(
    /** @type {Record<string, Listing>} */ ({})
  );
  const [version, setVersion] = useState(0);
  const settled = useDebounced(query.trim(), SEARCH_DEBOUNCE_MS);
  const store = useMemo(
    () => new Listings({ get: api.get, onChange: setListings }),
    []
  );
  useEffect(() => () => store.close(), []);

  const ids = accounts.map(account => account.id).join(',');
  useEffect(() => {
    store.list(accounts, version > 0);
  }, [ids, version]);

  const large = largeAccounts(accounts, listings);
  useEffect(() => {
    store.search(large, settled);
  }, [settled, large.map(account => account.id).join(',')]);

  /** Has the daemon ask every host again.
   * @returns {void} No value
   */
  const refresh = () => setVersion(version + 1);

  /**
   * @param {any} account - The account to list or search again
   * @returns {void} No value
   */
  const retry = account => store.retry(account);

  return { listings, retry, refresh, more: store.more.bind(store) };
};

/**
 * The Git accounts, the file remotes and each account's repositories, for
 * the Import dialog's search. It lives above the dialog's steps, so going
 * back to the search finds everything where it was.
 *
 * @param {string} query - The search as typed
 * @returns {ImportSources} The sources
 */
export const useImportSources = query => {
  const accounts = useResource(
    signal => api.get('/sources/git', { signal }),
    []
  );
  const remotes = useResource(
    signal => api.get('/sources/remotes', { signal }),
    []
  );
  /** @type {any[]} */
  const listed = (accounts.data?.accounts ?? []).filter(
    (/** @type {any} */ account) => account.lists
  );
  const listings = useListings(listed, query);
  /** Lists every account and remote again, the hosts asked again too. */
  const refresh = () => {
    listings.refresh();
    void remotes.reload();
  };

  return {
    accounts,
    remotes,
    listings: listings.listings,
    retry: listings.retry,
    more: listings.more,
    refresh,
  };
};
