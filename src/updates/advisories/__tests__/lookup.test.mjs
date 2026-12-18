import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fakeSystem } from '../../__tests__/fake-system.mjs';
import {
  ADVISORY_MIN_INTERVAL_MS,
  ADVISORY_RETRY_MS,
  ADVISORY_TTL_MS,
  MAX_DETAIL_MISSES,
  NODE_CORE_INDEX,
} from '../constants.mjs';
import { lookUpAdvisories, withAdvisories } from '../lookup.mjs';
import { advisoryTargets } from '../targets.mjs';
import { CORE_INDEX, GHSA, UBUNTU_GIT, USN_GIT } from './fixtures.mjs';

/** @import { UpdateItem } from '../../types.d.ts' */
/** @import { AdvisoryCache, AdvisoryTarget } from '../types.d.ts' */

const BATCH = 'https://api.osv.dev/v1/querybatch';
const GHSA_URL = `https://api.osv.dev/v1/vulns/${GHSA.id}`;
const HOUR = 3_600_000;

const CLAUDE = {
  itemId: 'agent:claude',
  source: /** @type {const} */ ('osv'),
  ecosystem: 'npm',
  name: '@anthropic-ai/claude-code',
  version: '2.1.0',
  key: 'osv|npm|@anthropic-ai/claude-code|2.1.0',
};

const NODE = {
  itemId: 'system:node',
  source: /** @type {const} */ ('node'),
  ecosystem: 'Node.js',
  name: 'node',
  version: '24.12.0',
  key: 'node|Node.js|node|24.12.0',
};

/** @type {AdvisoryTarget[]} */
const TARGETS = [CLAUDE, NODE];

/**
 * A system where OSV knows one advisory of Claude Code and the Node.js
 * database the fixture's.
 *
 * @param {{ osvDown?: boolean, detailDown?: boolean }} [options] - What fails
 * @returns {ReturnType<typeof fakeSystem>} The system
 */
const online = (options = {}) =>
  fakeSystem({
    posts: {
      [BATCH]: body => {
        if (options.osvDown) {
          throw new Error('503 Service Unavailable Bearer hidden123');
        }

        return {
          results: body.queries.map((/** @type {any} */ query) =>
            query.package.name === CLAUDE.name
              ? { vulns: [{ id: GHSA.id, modified: GHSA.modified }] }
              : {}
          ),
        };
      },
    },
    registry: {
      ...(options.detailDown ? {} : { [GHSA_URL]: GHSA }),
      [NODE_CORE_INDEX]: CORE_INDEX,
    },
  });

/**
 * Looks up with a fake system.
 *
 * @param {ReturnType<typeof fakeSystem>} deps - The system
 * @param {AdvisoryCache} cache - The cache
 * @param {{ now: number, force?: boolean, targets?: AdvisoryTarget[] }} when
 * - The time, whether forced and the targets
 * @returns {Promise<AdvisoryCache>} The new cache
 */
const lookUp = (deps, cache, { now, force = false, targets = TARGETS }) =>
  lookUpAdvisories({ deps, targets, cache, now, force });

describe('advisory lookup', () => {
  it('asks OSV in one batch and the Node.js database, and caches the answers', async () => {
    const deps = online();
    const cache = await lookUp(deps, { entries: {} }, { now: HOUR });

    assert.equal(deps.posted.length, 1);
    assert.deepEqual(deps.posted[0]?.body, {
      queries: [
        {
          package: { name: CLAUDE.name, ecosystem: 'npm' },
          version: '2.1.0',
        },
      ],
    });
    assert.deepEqual(deps.fetched, [GHSA_URL, NODE_CORE_INDEX]);
    assert.equal(cache.error, null);
    assert.equal(cache.entries[CLAUDE.key]?.advisories[0]?.fixed, '2.1.251');
    assert.deepEqual(
      cache.entries[NODE.key]?.advisories.map(entry => entry.id),
      ['CVE-2026-106072', 'NSWG-CORE-3']
    );

    const again = await lookUp(deps, cache, { now: 2 * HOUR });

    assert.equal(deps.posted.length, 1, 'fresh answers are reused');
    assert.deepEqual(again.entries, cache.entries);
  });

  it('asks again once the answers are old, without rereading unchanged details', async () => {
    const deps = online();
    const first = await lookUp(deps, { entries: {} }, { now: 0 });

    deps.fetched.length = 0;
    await lookUp(deps, first, { now: ADVISORY_TTL_MS });

    assert.equal(deps.posted.length, 2);
    assert.deepEqual(deps.fetched, [NODE_CORE_INDEX]);
  });

  it('lets Check now ask again, but not more than every few minutes', async () => {
    const deps = online();
    const first = await lookUp(deps, { entries: {} }, { now: 0 });

    await lookUp(deps, first, {
      now: ADVISORY_MIN_INTERVAL_MS - 1,
      force: true,
    });
    assert.equal(deps.posted.length, 1);

    await lookUp(deps, first, { now: ADVISORY_MIN_INTERVAL_MS, force: true });
    assert.equal(deps.posted.length, 2);
  });

  it('keeps one source answering when the other fails, and waits before asking again', async () => {
    const deps = online({ osvDown: true });
    const cache = await lookUp(deps, { entries: {} }, { now: 0 });

    assert.equal(
      cache.error,
      'api.osv.dev: 503 Service Unavailable Bearer [redacted]'
    );
    assert.equal(cache.failedAt, 0);
    assert.equal(cache.entries[CLAUDE.key], undefined);
    assert.equal(cache.entries[NODE.key]?.advisories.length, 2);

    await lookUp(deps, cache, { now: ADVISORY_RETRY_MS - 1 });
    assert.equal(deps.posted.length, 1, 'backs off after a failure');

    await lookUp(deps, cache, { now: ADVISORY_RETRY_MS });
    assert.equal(deps.posted.length, 2);
  });

  it('lists an advisory whose details could not be read by its id, and asks again sooner', async () => {
    const deps = online({ detailDown: true });
    const cache = await lookUp(deps, { entries: {} }, { now: 0 });
    const entry = cache.entries[CLAUDE.key];

    assert.equal(entry?.partial, true);
    assert.deepEqual(
      entry?.advisories.map(advisory => [advisory.id, advisory.summary]),
      [[GHSA.id, null]]
    );
    assert.match(cache.error ?? '', /some advisory details could not be read/);

    const next = await lookUp(online(), cache, { now: ADVISORY_RETRY_MS });

    assert.equal(next.entries[CLAUDE.key]?.partial, undefined);
    assert.equal(next.error, null);
  });

  it('keeps the details read before when a changed advisory cannot be reread, and stops calling it partial after a few tries', async () => {
    const first = await lookUp(online(), { entries: {} }, { now: 0 });
    /** @type {AdvisoryCache} */
    let cache = {
      ...first,
      entries: {
        ...first.entries,
        [CLAUDE.key]: {
          .../** @type {any} */ (first.entries[CLAUDE.key]),
          modified: { [GHSA.id]: 'older' },
        },
      },
    };

    for (let round = 1; round <= MAX_DETAIL_MISSES; round++) {
      cache = await lookUp(online({ detailDown: true }), cache, {
        now: round * ADVISORY_TTL_MS,
      });

      const entry = cache.entries[CLAUDE.key];

      assert.equal(entry?.advisories[0]?.fixed, '2.1.251', 'details kept');
      assert.equal(entry?.misses?.[GHSA.id], round);
      assert.equal(
        entry?.partial,
        round < MAX_DETAIL_MISSES ? true : undefined
      );
    }

    assert.equal(cache.error, null);

    const read = await lookUp(online(), cache, {
      now: (MAX_DETAIL_MISSES + 1) * ADVISORY_TTL_MS,
    });

    assert.equal(read.entries[CLAUDE.key]?.misses, undefined);
    assert.equal(read.entries[CLAUDE.key]?.modified[GHSA.id], GHSA.modified);
  });

  it("leaves out a distribution's notices, which repeat its per-CVE records, and ids that are no safe id", async () => {
    const git = {
      itemId: 'system:git',
      source: /** @type {const} */ ('osv'),
      ecosystem: 'Ubuntu:24.04:LTS',
      name: 'git',
      version: '1:2.43.0-1ubuntu7',
      key: 'osv|Ubuntu:24.04:LTS|git|1:2.43.0-1ubuntu7',
    };
    const deps = fakeSystem({
      posts: {
        [BATCH]: () => ({
          results: [
            {
              vulns: [
                { id: UBUNTU_GIT.id, modified: UBUNTU_GIT.modified },
                { id: USN_GIT.id, modified: USN_GIT.modified },
                { id: 'GHSA-(x)', modified: '1' },
              ],
            },
          ],
        }),
      },
      registry: {
        [`https://api.osv.dev/v1/vulns/${UBUNTU_GIT.id}`]: UBUNTU_GIT,
        [`https://api.osv.dev/v1/vulns/${USN_GIT.id}`]: USN_GIT,
      },
    });
    const cache = await lookUp(
      deps,
      { entries: {} },
      { now: 0, targets: [git] }
    );

    assert.deepEqual(
      cache.entries[git.key]?.advisories.map(advisory => advisory.id),
      [UBUNTU_GIT.id]
    );
    assert.deepEqual(deps.fetched, [
      `https://api.osv.dev/v1/vulns/${UBUNTU_GIT.id}`,
    ]);
  });

  it('reports a malformed advisory by its id, or not at all', () => {
    /** @type {AdvisoryCache} */
    const cache = {
      entries: {
        [CLAUDE.key]: {
          at: 1,
          modified: {},
          advisories: [
            {
              id: 'GHSA-ok',
              aliases: [],
              severity: null,
              score: null,
              cvss: null,
              summary: 'x'.repeat(5000),
              fixed: null,
              url: 'https://osv.dev/vulnerability/GHSA-ok',
            },
            {
              id: '',
              aliases: [],
              severity: null,
              score: null,
              cvss: null,
              summary: null,
              fixed: null,
              url: 'https://osv.dev/vulnerability/',
            },
          ],
        },
      },
    };
    /** @type {any[]} */
    const items = [{ id: 'agent:claude', label: 'Claude Code' }];
    const [claude] = withAdvisories(items, [CLAUDE], cache).items;

    assert.deepEqual(
      claude?.advisories?.map(advisory => [advisory.id, advisory.summary]),
      [['GHSA-ok', null]]
    );
  });

  it('forgets components no longer installed', async () => {
    const deps = online();
    const cache = await lookUp(deps, { entries: {} }, { now: 0 });
    const next = await lookUp(deps, cache, { now: 1, targets: [NODE] });

    assert.deepEqual(Object.keys(next.entries), [NODE.key]);
  });

  it('adds the advisories to the components and says when they were checked', async () => {
    const deps = online();
    const cache = await lookUp(deps, { entries: {} }, { now: 7 });
    /** @type {any[]} */
    const items = [
      { id: 'agent:claude', label: 'Claude Code' },
      { id: 'vespiary', label: 'Vespiary' },
    ];
    const result = withAdvisories(items, TARGETS, cache);

    assert.equal(result.items[0]?.advisories?.length, 1);
    assert.equal('advisories' in (result.items[1] ?? {}), false);
    assert.deepEqual(result.status, {
      enabled: true,
      checkedAt: 7,
      error: null,
    });
  });
});

/**
 * A component.
 *
 * @param {Partial<UpdateItem>} fields - Its fields
 * @returns {UpdateItem} The component
 */
const item = fields => ({
  id: 'system:x',
  kind: 'system',
  label: 'x',
  latest: null,
  state: 'current',
  path: null,
  applicable: false,
  command: null,
  note: null,
  installed: null,
  source: null,
  install: 'other',
  ...fields,
});

describe('advisory targets', () => {
  const FORMAT =
    '-f=${db:Status-Abbrev}\t${Version}\t${source:Package}\t${source:Version}\n';

  it('asks npm about agent CLIs, Ubuntu about apt packages and the Node.js database about Node.js', async () => {
    const deps = fakeSystem({
      files: { '/etc/os-release': 'ID=ubuntu\nVERSION_ID="24.04"\n' },
      commands: {
        [`dpkg-query -W ${FORMAT} git`]: {
          stdout: 'ii \t1:2.43.0-1ubuntu7\tgit\t1:2.43.0-1ubuntu7\n',
        },
      },
    });
    const apt = /** @type {const} */ ({ install: 'package', source: 'apt' });
    const targets = await advisoryTargets(deps, [
      item({ id: 'agent:claude', kind: 'agent', installed: '2.1.0' }),
      item({ id: 'agent:codex', kind: 'agent', installed: null }),
      item({ id: 'system:git', installed: '1:2.43.0-1ubuntu7', ...apt }),
      item({ id: 'system:node', installed: '24.12.0' }),
      item({
        id: 'system:tmux',
        installed: '3.4',
        install: 'package',
        source: 'pacman',
      }),
      item({ id: 'vespiary', kind: 'vespiary', installed: '0.3.0' }),
    ]);

    assert.deepEqual(
      targets.map(target => target.key),
      [
        'osv|npm|@anthropic-ai/claude-code|2.1.0',
        'osv|Ubuntu:24.04:LTS|git|1:2.43.0-1ubuntu7',
        'node|Node.js|node|24.12.0',
      ]
    );
  });

  it("reads NodeSource's Node.js from apt against upstream's database, by its upstream version", async () => {
    const deps = fakeSystem({
      files: { '/etc/os-release': 'ID=debian\nVERSION_ID="12"\n' },
    });
    const targets = await advisoryTargets(deps, [
      item({
        id: 'system:node',
        installed: '24.12.0-1nodesource1',
        install: 'package',
        source: 'apt',
      }),
    ]);

    assert.deepEqual(
      targets.map(target => target.key),
      ['node|Node.js|node|24.12.0']
    );
  });

  it("never reads the distribution's Node.js against upstream's database, and asks nothing where the release is unknown", async () => {
    const deps = fakeSystem({
      files: { '/etc/os-release': 'ID=linuxmint\nVERSION_ID="22"\n' },
    });
    const apt = /** @type {const} */ ({ install: 'package', source: 'apt' });
    const targets = await advisoryTargets(deps, [
      item({ id: 'system:node', installed: '18.19.1+dfsg-6ubuntu5', ...apt }),
      item({ id: 'system:git', installed: '1:2.43.0-1ubuntu7', ...apt }),
    ]);

    assert.deepEqual(targets, []);
  });
});
