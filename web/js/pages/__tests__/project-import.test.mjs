import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { KNOWN_HOSTS as SERVER_HOSTS } from '#git/constants.mjs';
import { parseRemote } from '#git/remote.mjs';

import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { activeIndex, moveActive } from '../../components/search-picker.mjs';
import {
  ALL,
  entriesOf,
  listingOf,
  listingQuery,
  matches,
  NO_LISTING,
  partial,
  partialNote,
  REMOTES,
  REPO_LIMIT,
  searchEntries,
} from '../projects/import-sources.mjs';
import {
  gitHostOf,
  KNOWN_HOSTS,
  kindLabel,
  sourceIcon,
} from '../projects/sources.mjs';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/projects' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { ResultOption } = await import('../projects/import-search.mjs');
const { accountOnHost } = await import('../projects/project-git.mjs');
const { Listings, largeAccounts } =
  await import('../projects/use-listings.mjs');

/** @import { Listing } from '../projects/import-sources.mjs' */

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 18);

/**
 * A repository as the daemon lists it.
 *
 * @param {string} path - `owner/name`
 * @param {Record<string, unknown>} [fields] - What differs
 * @returns {any} The repository
 */
const repo = (path, fields = {}) => ({
  id: path,
  path,
  defaultBranch: 'main',
  private: true,
  canPush: true,
  description: null,
  updatedAt: null,
  ...fields,
});

const ACCOUNTS = [
  {
    id: 'ga1',
    label: 'acme',
    host: 'github.com',
    hostType: 'github',
    lists: true,
  },
  {
    id: 'ga2',
    label: 'ops',
    host: 'gitlab.example.com',
    hostType: 'gitlab',
    lists: true,
  },
  {
    id: 'ga3',
    label: 'home',
    host: 'git.example.com',
    hostType: 'gitea',
    lists: true,
  },
  {
    id: 'ga4',
    label: 'deploy-key',
    host: 'git.example.org',
    hostType: 'generic',
    method: 'ssh',
    lists: false,
  },
];

const REMOTE_LIST = [
  {
    id: 'fr1',
    name: 'design-nas',
    kind: 'smb',
    host: 'nas.example.com',
    share: 'design',
  },
  {
    id: 'fr2',
    name: 'web-prod',
    kind: 'sftp',
    host: 'files.example.com',
    hostKey: null,
  },
];

/** @type {Record<string, Listing>} */
const LISTINGS = {
  // Every repository of acme fits one page.
  ga1: listingOf({
    repos: [
      repo('acme/acme-web', {
        description: 'The storefront',
        updatedAt: NOW - 3 * DAY,
      }),
      repo('acme/billing-api', { updatedAt: NOW - DAY }),
      repo('acme/status-page', { private: false, canPush: false }),
    ],
    total: 3,
  }),
  // ops reaches more than a page: the daemon searched it for `api`.
  ga2: {
    ...listingOf({ repos: [repo('ops/aardvark')], total: 340 }),
    found: {
      query: 'api',
      repos: [repo('ops/payments-api', { id: '17', updatedAt: NOW - 2 * DAY })],
      matched: 1,
    },
  },
  // home's token was refused.
  ga3: { ...NO_LISTING, loading: false, error: new Error('HTTP 401') },
};

/**
 * The titles of entries, in order.
 *
 * @param {{ title: string }[]} entries - The entries
 * @returns {string[]} Their titles
 */
const titles = entries => entries.map(entry => entry.title);

describe('the Import dialog’s combined search', () => {
  const all = { accounts: ACCOUNTS, remotes: REMOTE_LIST, listings: LISTINGS };

  it('lists every account’s repositories, then typed URLs and remotes', () => {
    const entries = searchEntries({ ...all, query: '' });

    assert.deepEqual(titles(entries), [
      'acme/billing-api',
      'acme/acme-web',
      'acme/status-page',
      'ops/aardvark',
      'deploy-key',
      'design-nas',
      'web-prod',
    ]);
    const [api, web, status] = entries;
    assert.equal(api?.icon, 'github');
    assert.equal(api?.via, 'GitHub · acme');
    assert.equal(web?.description, 'The storefront');
    assert.deepEqual([status?.private, status?.canPush], [false, false]);
    assert.equal(entries[3]?.icon, 'gitlab');
    assert.equal(entries[4]?.type, 'url');
    assert.equal(entries[4]?.icon, 'git');
    assert.match(entries[4]?.description ?? '', /SSH key reaches git only/);
    assert.equal(entries[5]?.via, 'Samba · nas.example.com/design');
    assert.equal(entries[5]?.disabled, false);
    assert.equal(entries[6]?.disabled, true, 'an unpinned SSH remote waits');
  });

  it('filters as you type, with the daemon’s matches for a large account', () => {
    assert.deepEqual(titles(searchEntries({ ...all, query: 'API' })), [
      'acme/billing-api',
      'ops/payments-api',
    ]);
    assert.deepEqual(
      titles(searchEntries({ ...all, query: 'payments api' })),
      ['ops/payments-api'],
      'words typed after the search narrow its matches here'
    );
    assert.deepEqual(
      titles(searchEntries({ ...all, query: 'aard' })),
      ['ops/aardvark'],
      'a search the daemon has not answered filters the first page meanwhile'
    );
    assert.deepEqual(titles(searchEntries({ ...all, query: 'storefront' })), [
      'acme/acme-web',
    ]);
    assert.deepEqual(titles(searchEntries({ ...all, query: 'samba' })), [
      'design-nas',
    ]);
    assert.deepEqual(titles(searchEntries({ ...all, query: 'zzz' })), []);
  });

  it('narrows to one account or the file remotes with a chip', () => {
    const entries = searchEntries({ ...all, query: '' });

    assert.equal(entriesOf(entries, ALL).length, entries.length);
    assert.deepEqual(titles(entriesOf(entries, 'ga2')), ['ops/aardvark']);
    assert.deepEqual(titles(entriesOf(entries, REMOTES)), [
      'design-nas',
      'web-prod',
    ]);
    assert.deepEqual(entriesOf(entries, 'ga3'), [], 'a failed account');
  });

  it('says what a large account leaves out, and nothing for the others', () => {
    const [acme, ops, home] = ACCOUNTS;

    assert.equal(partialNote(acme, LISTINGS.ga1, ''), null);
    assert.equal(partialNote(home, LISTINGS.ga3, ''), null);
    assert.equal(partialNote(ops, undefined, ''), null);
    assert.match(
      partialNote(ops, LISTINGS.ga2, '') ?? '',
      /ops reaches 340 repositories: these are the 1 changed most recently/
    );
    assert.match(
      partialNote(ops, LISTINGS.ga2, 'web') ?? '',
      /Searching the 340 repositories of ops/
    );
    assert.equal(partialNote(ops, LISTINGS.ga2, 'api'), null);
    const capped = /** @type {Listing} */ ({
      ...LISTINGS.ga2,
      found: { query: 'a', repos: [repo('ops/a')], matched: 250 },
    });
    assert.match(partialNote(ops, capped, 'a') ?? '', /first 1 of 250/);
    const failed = /** @type {Listing} */ ({
      ...LISTINGS.ga2,
      searchError: new Error('timed out'),
    });
    assert.equal(
      partialNote(ops, failed, 'web'),
      null,
      'a failed search has a notice of its own'
    );
  });

  it('counts a large account’s matches as a lower bound until a search covers it', () => {
    assert.equal(partial(LISTINGS.ga1, ''), false, 'a complete account');
    assert.equal(partial(LISTINGS.ga3, ''), false, 'a failed account');
    assert.equal(partial(LISTINGS.ga2, ''), true, 'its first page only');
    assert.equal(partial(LISTINGS.ga2, 'web'), true, 'its search is not in');
    assert.equal(partial(LISTINGS.ga2, 'api'), false, 'every match is in');
    const capped = /** @type {Listing} */ ({
      ...LISTINGS.ga2,
      found: { query: 'a', repos: [repo('ops/a')], matched: 250 },
    });
    assert.equal(partial(capped, 'a'), true, 'more matches than a page');
  });

  it('asks for one page, searched and refreshed on demand', () => {
    assert.equal(listingQuery(), `limit=${REPO_LIMIT}&sort=recent`);
    assert.equal(
      listingQuery({ search: ' api web ', refresh: true }),
      `limit=${REPO_LIMIT}&sort=recent&search=api+web&refresh=1`
    );
    assert.equal(listingOf({ repos: [], total: 0 }).complete, true);
    assert.equal(listingOf({ repos: [repo('a/b')], total: 2 }).complete, false);
    assert.ok(matches('Acme/Web site', 'web ACME'));
    assert.ok(!matches('acme/web', 'web api'));
  });

  it('shows each result’s source icon, name, visibility, branch and last change', () => {
    const [entry] = searchEntries({ ...all, query: 'billing' });
    const node = /** @type {any} */ (
      ResultOption({ entry: /** @type {any} */ (entry) })
    );
    const text = JSON.stringify(node, (key, value) =>
      key === '__source' || key === '__self' ? undefined : value
    );

    assert.equal(node.props.children[0].type, IntegrationIcon);
    assert.equal(node.props.children[0].props.kind, 'github');
    assert.match(text, /acme\/billing-api/);
    assert.match(text, /private/);
    assert.match(text, /GitHub · acme/);
    assert.match(text, /main · updated /);
  });
});

/**
 * A daemon whose answers the test hands out one by one: each request waits
 * until it is answered, and an abort rejects it as fetch does unless the
 * request is `deaf`, which answers late anyway.
 *
 * @returns {{ get: (path: string, options: { signal: AbortSignal }) => Promise<any>, requests: any[], answer: (match: RegExp, body: any) => void, fail: (match: RegExp, error: Error) => void, deaf: boolean }}
 * The fake
 */
const fakeDaemon = () => {
  /** @type {any[]} */
  const requests = [];
  const daemon = {
    deaf: false,
    requests,
    /**
     * @param {string} path - The request's path
     * @param {{ signal: AbortSignal }} options - Its signal
     * @returns {Promise<any>} Its answer
     */
    get(path, { signal }) {
      return new Promise((resolve, reject) => {
        const request = { path, resolve, reject, done: false };
        requests.push(request);
        if (!daemon.deaf) {
          signal.addEventListener('abort', () => {
            request.done = true;
            reject(new DOMException('aborted', 'AbortError'));
          });
        }
      });
    },
    /**
     * @param {RegExp} match - Which open request
     * @param {any} body - Its answer
     */
    answer(match, body) {
      const request = requests.find(r => !r.done && match.test(r.path));
      assert.ok(request, `a request for ${match}`);
      request.done = true;
      request.resolve(body);
    },
    /**
     * @param {RegExp} match - Which open request
     * @param {Error} error - Why it failed
     */
    fail(match, error) {
      const request = requests.find(r => !r.done && match.test(r.path));
      assert.ok(request, `a request for ${match}`);
      request.done = true;
      request.reject(error);
    },
  };

  return daemon;
};

/** Lets pending promise callbacks run. */
const settle = () => new Promise(resolve => setImmediate(resolve));

const LARGE = { repos: [repo('ops/aardvark')], total: 340 };

/**
 * A store over a fake daemon, and its last listings.
 *
 * @returns {{ daemon: ReturnType<typeof fakeDaemon>, store: InstanceType<typeof Listings>, now: () => Record<string, Listing> }}
 * The fake, the store and its listings
 */
const setUp = () => {
  const daemon = fakeDaemon();
  /** @type {Record<string, Listing>} */
  let last = {};
  const store = new Listings({
    get: daemon.get,
    onChange: listings => {
      last = listings;
    },
  });

  return { daemon, store, now: () => last };
};

describe('the Import dialog’s listings, account by account', () => {
  const [acme, ops, home] = ACCOUNTS;
  const accounts = [acme, ops, home];

  it('replaces earlier pages when the repository snapshot changes', async () => {
    const { daemon, store, now } = setUp();
    store.list([ops]);
    daemon.answer(/ga2/u, { ...LARGE, generation: 'old' });
    await settle();
    const pending = store.more(
      'ga2',
      '',
      'ops/aardvark',
      new AbortController().signal
    );
    daemon.answer(/generation=old/u, {
      repos: [repo('ops/new')],
      total: 2,
      generation: 'new',
      restarted: true,
    });
    await pending;
    assert.deepEqual(now().ga2?.repos, [repo('ops/new')]);
    assert.equal(now().ga2?.complete, false);
    assert.equal(now().ga2?.restarted, true);
    const more = store.more('ga2', '', 'ops/new', new AbortController().signal);
    daemon.answer(/generation=new/u, {
      repos: [repo('ops/next')],
      total: 2,
      generation: 'new',
    });
    await more;
    assert.equal(now().ga2?.restarted, false);
    store.close();
  });

  it('lists every account on its own: a slow or failing one holds up none', async () => {
    const { daemon, store, now } = setUp();
    store.list(accounts);
    assert.deepEqual(
      daemon.requests.map(r => r.path),
      accounts.map(
        account =>
          `/sources/git/${account.id}/repos?limit=${REPO_LIMIT}&sort=recent`
      )
    );

    daemon.fail(/ga3/u, new Error('git.example.com answered HTTP 401'));
    daemon.answer(/ga1/u, { repos: [repo('acme/web')], total: 1 });
    await settle();
    assert.equal(now().ga1?.loading, false);
    assert.equal(now().ga1?.complete, true);
    assert.equal(now().ga2?.loading, true, 'ops is still on its way');
    assert.match(now().ga3?.error?.message ?? '', /HTTP 401/);
    assert.deepEqual(
      titles(
        searchEntries({ accounts, remotes: [], listings: now(), query: '' })
      ),
      ['acme/web'],
      'the answered account lists while the others wait or fail'
    );

    daemon.answer(/ga2/u, LARGE);
    await settle();
    assert.deepEqual(
      largeAccounts(accounts, now()).map(account => account.id),
      ['ga2']
    );

    store.retry(home);
    assert.equal(now().ga3?.loading, true);
    assert.equal(now().ga3?.error, null);
    daemon.answer(/ga3/u, { repos: [repo('home/lab')], total: 1 });
    await settle();
    assert.equal(now().ga3?.complete, true, 'Try again lists it again');
    store.close();
  });

  it('stops the spinner of a search given up, and ignores its late answer', async () => {
    const { daemon, store, now } = setUp();
    daemon.deaf = true;
    store.list([ops]);
    daemon.answer(/ga2/u, LARGE);
    await settle();

    store.search([ops], 'api');
    assert.equal(now().ga2?.searching, true);
    assert.match(daemon.requests.at(-1).path, /search=api/u);
    store.search([ops], '');
    assert.equal(now().ga2?.searching, false, 'the search box was cleared');
    daemon.answer(/search=api/u, { repos: [], matched: 0 });
    await settle();
    assert.equal(now().ga2?.found, null, 'the aborted answer is dropped');

    store.search([ops], 'web');
    store.search([], 'web');
    assert.equal(
      now().ga2?.searching,
      false,
      'an account that drops out of the large ones stops too'
    );
    store.close();
  });

  it('keeps a failed search apart from a failed listing, and searches again', async () => {
    const { daemon, store, now } = setUp();
    store.list([ops]);
    daemon.answer(/ga2/u, LARGE);
    await settle();

    store.search([ops], 'pay');
    daemon.fail(/search=pay/u, new Error('the daemon timed out'));
    await settle();
    assert.equal(now().ga2?.error, null, 'the account is not broken');
    assert.match(now().ga2?.searchError?.message ?? '', /timed out/);
    assert.equal(now().ga2?.searching, false);
    assert.deepEqual(
      largeAccounts([ops], now()).map(account => account.id),
      ['ga2'],
      'the next keystroke searches it again'
    );

    store.retry(ops);
    assert.match(
      daemon.requests.at(-1).path,
      /search=pay/u,
      'Search again runs the search, not the first page'
    );
    assert.equal(now().ga2?.searchError, null);
    daemon.answer(/search=pay/u, {
      repos: [repo('ops/payments-api')],
      matched: 1,
    });
    await settle();
    assert.deepEqual(
      titles(
        searchEntries({
          accounts: [ops],
          remotes: [],
          listings: now(),
          query: 'pay',
        })
      ),
      ['ops/payments-api']
    );
    store.close();
  });
});

describe('the Import dialog’s keyboard selection', () => {
  const options = [{ id: 'a' }, { id: 'b', disabled: true }, { id: 'c' }];

  it('moves past options that cannot be picked and stops at the ends', () => {
    assert.equal(moveActive('ArrowDown', 0, options), 2);
    assert.equal(moveActive('ArrowDown', 2, options), 2);
    assert.equal(moveActive('ArrowUp', 2, options), 0);
    assert.equal(moveActive('ArrowUp', 0, options), 0);
    assert.equal(moveActive('a', 0, options), null);
    assert.equal(moveActive('ArrowDown', -1, []), -1);
  });

  it('keeps the active option while it is listed, else the first', () => {
    assert.equal(activeIndex(options, 'c'), 2);
    assert.equal(activeIndex(options, 'b'), 0, 'not one that cannot be picked');
    assert.equal(activeIndex(options, 'gone'), 0);
    assert.equal(activeIndex([{ id: 'x', disabled: true }], null), -1);
  });
});

describe('a project’s source icon', () => {
  const accounts = [
    { host: 'gitlab.example.com', hostType: 'gitlab' },
    { host: 'git.example.com:3000', hostType: 'gitea' },
    { host: 'git.example.org', hostType: 'generic' },
  ];
  /**
   * @param {string} sourceKind - The project's kind
   * @param {string} source - Its source
   * @returns {string} Its icon kind
   */
  const icon = (sourceKind, source) =>
    sourceIcon({ sourceKind, source }, accounts);

  it('tells git hosts apart by their accounts and the hosts everyone knows', () => {
    assert.equal(icon('git', 'https://github.com/acme/web.git'), 'github');
    assert.equal(icon('git', 'git@gitlab.com:acme/web.git'), 'gitlab');
    assert.equal(
      icon('git', 'ssh://git@gitlab.example.com:2222/acme/app.git'),
      'gitlab'
    );
    assert.equal(icon('git', 'https://git.example.com:3000/me/x'), 'gitea');
    assert.equal(icon('git', 'git@git.example.org:me/x.git'), 'git');
    assert.equal(icon('git', 'https://code.example.net/x.git'), 'git');
    assert.equal(icon('git', '/srv/repos/x.git'), 'git');
  });

  it('shows every other source by its kind, with its kind in words', () => {
    for (const [kind, label] of [
      ['path', 'local folder'],
      ['sftp', 'SFTP'],
      ['scp', 'SCP'],
      ['smb', 'Samba'],
    ]) {
      const shown = icon(kind, 'www');
      const tile = /** @type {any} */ (
        IntegrationIcon({ kind: shown, size: 'small' })
      );

      assert.equal(shown, kind);
      assert.equal(kindLabel(shown), label);
      assert.equal(tile.props['aria-hidden'], 'true');
      assert.equal(tile.props.class, 'integration-icon small');
    }

    assert.equal(kindLabel('gitea'), 'Gitea or Forgejo');
  });

  it('knows the hosts the daemon knows, and reads every URL form', () => {
    assert.deepEqual(
      KNOWN_HOSTS,
      Object.fromEntries(
        Object.entries(SERVER_HOSTS).map(([host, known]) => [host, known.type])
      )
    );
    assert.equal(gitHostOf('https://GitHub.com/a/b'), 'github.com');
    assert.equal(gitHostOf('deploy@host.example:a/b.git'), 'host.example');
    assert.equal(gitHostOf('file:///srv/x.git'), null);
    assert.equal(gitHostOf('relative/path'), null);
  });

  it('matches accounts to the same endpoints as the daemon, including ports', () => {
    const mapped = [{ id: 'one', host: 'one.example:8443' }];
    const source = 'https://one.example:8443/team/worker.git';
    const moved = 'https://one.example:8444/team/worker.git';
    for (const url of [
      source,
      moved,
      'https://ONE.example:443/a/b',
      'ssh://git@ONE.example:2222/a/b',
      'git@ONE.example:a/b',
    ]) {
      assert.equal(gitHostOf(url), parseRemote(url)?.host);
    }
    assert.equal(accountOnHost(source, mapped, 'one'), 'one');
    assert.equal(accountOnHost(moved, mapped, 'one'), '');
  });
});
