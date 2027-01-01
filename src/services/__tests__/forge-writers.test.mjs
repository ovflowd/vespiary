import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { appKey } from '#test/app-key.mjs';
import { createTestServices } from '#test/services.mjs';

import { bindProvider } from '../issues/forge-items.mjs';
import { forgeProviders } from '../issues/forge.mjs';

/** @import { ForgeRequest, IssueRepository } from '../issues/types.d.ts' */

/**
 * @param {number} id - An account
 * @returns {{ databaseId: number }} It
 */
const user = id => ({ databaseId: id });

/**
 * @param {unknown[]} nodes - What a connection holds
 * @param {boolean} [more] - Whether it holds more than that
 * @returns {Record<string, unknown>} The connection as GraphQL gives it
 */
const page = (nodes, more = false) => ({
  pageInfo: { hasNextPage: more },
  nodes,
});

/**
 * @param {number} id - Who renamed
 * @returns {Record<string, unknown>} The event
 */
const renamed = id => ({ __typename: 'RenamedTitleEvent', actor: user(id) });

/** An issue written by 1, edited by 2 and renamed by 3. */
const ITEM = {
  author: user(1),
  lastEditedAt: '2027-01-01T00:00:00Z',
  editor: user(2),
  userContentEdits: page([{ editor: user(2) }, { editor: user(1) }]),
  timelineItems: page([renamed(3)]),
};

/**
 * @param {IssueRepository['host']} host - The kind of host
 * @param {(path: string, options?: Parameters<ForgeRequest>[1]) => unknown}
 * answer - What it says
 * @returns {ReturnType<typeof bindProvider>} A repository there
 */
const repository = (host, answer) =>
  bindProvider(
    {
      projectId: 'project',
      connectionId: 'account',
      host,
      domain: 'git.example.com',
      path: 'acme/demo',
    },
    async (path, options) => answer(path, options),
    () => 0
  );

describe('who wrote a text, on GitHub', () => {
  it('names the author, every editor and whoever renamed it', async () => {
    const adapter = repository('github', () => ({
      data: { repository: { item: ITEM } },
    }));

    const ids = await adapter.writers('issue', '12');

    assert.deepEqual(ids, ['1', '2', '3']);
  });

  for (const [title, item] of /** @type {const} */ ([
    ['the author is gone', { ...ITEM, author: null }],
    ['the author is a bot', { ...ITEM, author: {} }],
    ['an editor is gone', { ...ITEM, userContentEdits: page([{}]) }],
    ['there are more edits', { ...ITEM, userContentEdits: page([], true) }],
    ['there are more renames', { ...ITEM, timelineItems: page([], true) }],
    ['an edit has no record', { ...ITEM, userContentEdits: page([]) }],
    [
      'it was moved from another repository',
      { ...ITEM, timelineItems: page([{ __typename: 'TransferredEvent' }]) },
    ],
    ['there is no such issue', null],
  ])) {
    it(`does not say when ${title}`, async () => {
      const adapter = repository('github', () => ({
        data: { repository: { item } },
      }));

      const ids = await adapter.writers('issue', '12');

      assert.equal(ids, null);
    });
  }

  it('does not say when the query failed', async () => {
    const adapter = repository('github', () => ({
      data: { repository: { item: ITEM } },
      errors: [{ message: 'Resource not accessible' }],
    }));

    const ids = await adapter.writers('issue', '12');

    assert.equal(ids, null);
  });
});

/**
 * @param {unknown[][]} notes - Pages of notes
 * @param {{ total?: number, item?: Record<string, unknown> }} [said] - How many
 * notes the host counts, and more of the issue
 * @returns {ReturnType<typeof repository>} An issue by account 1
 */
const gitlab = (notes, { total = notes.flat().length, item = {} } = {}) =>
  repository('gitlab', (path, options) => {
    const at = /notes\?per_page=100&page=(\d+)$/.exec(path)?.[1];

    if (!at) {
      return { author: { id: 1 }, ...item };
    }

    options?.counted?.(total);

    return notes[Number(at) - 1] ?? [];
  });

/**
 * @param {string} body - What it says
 * @returns {Record<string, unknown>} A system note by account 1
 */
const system = body => ({ system: true, author: { id: 1 }, body });

describe('who wrote a text, on GitLab', () => {
  it('names the author and whoever a system note is by', async () => {
    const full = Array.from({ length: 100 }, () => ({
      system: false,
      author: { id: 7 },
    }));
    const adapter = gitlab([full, [{ system: true, author: { id: 2 } }]]);

    const ids = await adapter.writers('issue', '12');

    assert.deepEqual(ids, ['1', '2']);
  });

  it('does not say when there are more notes than it reads', async () => {
    const full = Array.from({ length: 100 }, () => ({ system: false }));
    const adapter = gitlab([full, full, full, full, full, full]);

    const ids = await adapter.writers('issue', '12');

    assert.equal(ids, null);
  });

  const short = Array.from({ length: 99 }, () => ({ system: false }));
  for (const [title, adapter] of /** @type {const} */ ([
    // A clone is by whoever cloned, whoever wrote what it holds.
    ['it is a clone', gitlab([[system('cloned from acme/other#3')]])],
    ['it was moved here', gitlab([[system('moved from acme/other#3')]])],
    ['it was imported', gitlab([[]], { item: { imported: true } })],
    [
      'a note is kept from the account',
      gitlab([short, [system('changed the description')]], { total: 101 }),
    ],
    ['the last page misses one', gitlab([[]], { total: 1 })],
    ['the host does not count the notes', gitlab([[]], { total: Number.NaN })],
  ])) {
    it(`does not say when ${title}`, async () => {
      const ids = await adapter.writers('issue', '12');

      assert.equal(ids, null);
    });
  }

  it('says who wrote an issue that was cloned from, not to', async () => {
    const adapter = gitlab([[system('cloned to acme/other#3')]]);

    const ids = await adapter.writers('issue', '12');

    assert.deepEqual(ids, ['1']);
  });
});

it('reads GitLab’s count of the notes, also when it was asked before', async () => {
  await using fixture = await createTestServices();
  const { services, clock, paths } = fixture;
  await services.git.createAccount({
    label: 'GitLab',
    host: 'gitlab.com',
    hostType: 'gitlab',
    method: 'token',
    isDefault: true,
    secret: 'glpat-fake-token',
  });
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://gitlab.com/acme/demo.git',
  });
  let total = '1';
  const factory = forgeProviders(
    { services, paths, clock, log: createLogger({ level: 'silent' }) },
    async (url, options) => {
      const notes = new URL(String(url)).pathname.endsWith('/notes');

      if (new Headers(options?.headers).has('if-none-match')) {
        return new Response(null, { status: 304 });
      }

      return Response.json(
        notes
          ? [{ system: true, author: { id: 2 }, body: 'changed title' }]
          : { author: { id: 1 } },
        { headers: { etag: '"same"', ...(notes && { 'x-total': total }) } }
      );
    }
  );
  const adapter = await factory(project);
  assert.ok(adapter);

  const first = await adapter.writers('issue', '12');
  total = '2';
  const later = await adapter.writers('issue', '12');

  assert.deepEqual([first, later], [['1', '2'], null]);
});

it('does not say on Gitea, which keeps no editors to ask for', async () => {
  const adapter = repository('gitea', () =>
    assert.fail('Nothing is there to ask for')
  );

  const ids = await adapter.writers('issue', '12');

  assert.equal(ids, null);
});

for (const [host, endpoint] of /** @type {const} */ ([
  ['github.com', 'https://api.github.com/graphql'],
  ['ghe.example.com', 'https://ghe.example.com/api/graphql'],
])) {
  it(`asks ${host} who wrote an issue with a token that only reads`, async () => {
    await using fixture = await createTestServices();
    const { services, clock, paths } = fixture;
    await services.git.createAccount({
      label: 'GitHub App',
      host,
      hostType: 'github',
      method: 'github-app',
      appId: '123',
      isDefault: true,
      secret: appKey(),
    });
    const project = await services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `https://${host}/acme/demo.git`,
    });
    /** @type {any[]} */
    const asked = [];
    const factory = forgeProviders(
      { services, paths, clock, log: createLogger({ level: 'silent' }) },
      async (url, options) => {
        const { pathname } = new URL(String(url));

        if (pathname.endsWith('/installation')) {
          return Response.json({ id: 7 });
        }

        if (pathname.endsWith('/access_tokens')) {
          asked.push(JSON.parse(String(options?.body)).permissions);

          return Response.json({ token: 'ghs_installationToken' });
        }

        if (options?.method === 'DELETE') {
          return new Response(null, { status: 204 });
        }

        asked.push(String(url));

        return Response.json({ data: { repository: { item: ITEM } } });
      }
    );
    const adapter = await factory(project);
    assert.ok(adapter);

    const ids = await adapter.writers('issue', '12');

    assert.deepEqual(ids, ['1', '2', '3']);
    assert.deepEqual(asked, [{ issues: 'read' }, endpoint]);
  });
}
