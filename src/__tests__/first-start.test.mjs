import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { seedThroughStore } from '#cli/init/store.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSecurityModule } from '#security/index.mjs';
import { openStore } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createTestSchema, PG_URL } from '#test/stores.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { Store } from '#store/types.d.ts' */

/**
 * Keeps whoever writes the first settings waiting until every server that
 * starts got as far as it can.
 *
 * @param {Store} store - The store they start on
 * @returns {Promise<void>}
 */
const holdSettings = async store => {
  const pid = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const undone = new Error('undone');
  const holding = store.tx(async () => {
    await store.run(
      "INSERT INTO settings (key, value, version, updated_at) VALUES ('instance', '{}', 1, 1)"
    );
    const session = await store.get('SELECT pg_backend_pid() AS pid');
    pid.resolve(session?.pid);
    await waiting.promise;
    throw undone;
  });
  const held = await pid.promise;
  try {
    await waitUntil(() =>
      store.get(
        'SELECT pid FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid))',
        [held]
      )
    );
    await sleep(1000);
  } finally {
    waiting.resolve(undefined);
    await assert.rejects(holding, undone);
  }
};

// SQLite has one daemon.
it(
  'starts two servers for the first time with one seed',
  { skip: !PG_URL && 'needs PostgreSQL' },
  async () => {
    await using schema = await createTestSchema(String(PG_URL));
    const store = openStore({ driver: 'postgres', url: schema.url });
    await using resources = new AsyncDisposableStack();
    resources.defer(() => store.close());
    await migrate(store);
    const seed = {
      settings: { instance: { name: 'Home' } },
      projects: [
        {
          name: 'site',
          sourceKind: 'git',
          source: 'https://example.com/site.git',
          defaultBranch: 'main',
        },
      ],
      people: [{ name: 'Alice', roles: ['owner'] }],
      accounts: [],
    };
    const [held, ...started] = await Promise.allSettled([
      holdSettings(store),
      ...['one', 'two'].map(async name => {
        const daemon = await startTestDaemon({
          seed,
          env: { VESPIARY_STORE_URL: schema.url, VESPIARY_NODE_NAME: name },
        });
        resources.use(daemon);
        const people = await daemon.services.people.list();
        const projects = await daemon.services.projects.list();

        return [people.length, projects.length];
      }),
    ]);

    assert.equal(held.status, 'fulfilled', String(Object(held).reason));
    assert.deepEqual(
      started.map(one =>
        one.status === 'fulfilled' ? one.value : String(one.reason)
      ),
      [
        [1, 1],
        [1, 1],
      ]
    );
  }
);

it(
  'follows a setting that another server saves while this one starts',
  { skip: !PG_URL && 'needs PostgreSQL' },
  async () => {
    await using schema = await createTestSchema(String(PG_URL));
    await using resources = new AsyncDisposableStack();
    const start = async (
      /** @type {string} */ name,
      /** @type {any[] | undefined} */ modules
    ) => {
      const daemon = await startTestDaemon({
        env: { VESPIARY_STORE_URL: schema.url, VESPIARY_NODE_NAME: name },
        modules,
      });
      resources.use(daemon);

      return daemon;
    };
    const one = await start('one', undefined);
    let asked = false;
    /** An open page asks the new server as soon as it listens. */
    const page = {
      name: 'page',
      routes(/** @type {unknown} */ _app, /** @type {any} */ { services }) {
        const { checkStale } = services.requests;
        services.requests.checkStale = async (
          /** @type {unknown[]} */ ...args
        ) => {
          const result = await checkStale(...args);
          if (!asked) {
            asked = true;
            await services.settings.getAll();
            await one.services.settings.update('security', {
              gate: { extraDeny: ['curl'] },
            });
          }

          return result;
        };
      },
    };
    const two = await start('two', [page, createSecurityModule()]);
    assert.ok(asked);
    await waitUntil(async () => {
      const { version } = await two.services.settings.entry('security');
      const gate = await readFile(join(two.home, 'gate.json'), 'utf8');

      return version === 1 && gate.includes('curl');
    });
  }
);

it(
  'sets two servers up at once with one configuration',
  { skip: !PG_URL && 'needs PostgreSQL' },
  async () => {
    await using schema = await createTestSchema(String(PG_URL));
    await using dir = await tempDirectory('vsp-init-');
    const store = openStore({ driver: 'postgres', url: schema.url });
    await using resources = new AsyncDisposableStack();
    resources.defer(() => store.close());
    await migrate(store);
    const project = {
      name: 'site',
      sourceKind: 'git',
      source: 'https://example.com/site.git',
      defaultBranch: 'main',
    };
    const init = (/** @type {string} */ nodeId) =>
      seedThroughStore({
        input: {
          name: 'Home',
          projects: [project],
          people: [{ name: 'Alice', roles: ['owner'] }],
          accounts: [],
          channels: [],
        },
        config: /** @type {any} */ ({
          store: { driver: 'postgres', url: schema.url },
        }),
        env: {},
        satellite: false,
        onStep: () => {},
        masterKey: Buffer.alloc(32, 7),
        paths: createPaths(dir.path),
        nodeId,
      });
    const [held, ...outcomes] = await Promise.allSettled([
      holdSettings(store),
      init('n_one'),
      init('n_two'),
    ]);
    assert.equal(held.status, 'fulfilled', String(Object(held).reason));
    assert.deepEqual(
      outcomes
        .map(one =>
          one.status === 'fulfilled'
            ? one.value.seed.seeded.projects.length
            : String(one.reason)
        )
        .toSorted(),
      [0, 1]
    );
    const people = await store.all('SELECT name FROM people');
    assert.deepEqual(
      people.map(({ name }) => name),
      ['Alice']
    );
  }
);
