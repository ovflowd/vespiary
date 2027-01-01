import { strict as assert } from 'node:assert';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  createTestDatabase,
  DRIVERS,
  migratedDatabase,
  PG_URL,
} from '#test/stores.mjs';

import {
  CACHED_TABLES,
  SQLITE_FILE_MODE,
  STORE_CACHE_BYTES,
  STORE_CACHE_ENTRY_BYTES,
} from '../constants.mjs';
import { DERIVED_TABLES, TABLES } from '../copy-tables.mjs';
import { openStore } from '../index.mjs';
import { migrate } from '../migrate.mjs';
import { cachePage, readForPage } from '../page-reads.mjs';
import { createShelf } from '../read-cache-entries.mjs';
import { createReadCache } from '../read-cache.mjs';

/** @import { CacheStats, Store } from '../types.d.ts' */

/**
 * Runs `fn` as one request of a dashboard page does.
 *
 * @param {() => Promise<any>} fn - The reads
 * @returns {Promise<any>} What `fn` returned
 */
const page = fn =>
  readForPage(async end => {
    cachePage();

    try {
      const result = await fn();

      return result;
    } finally {
      end();
    }
  });

const PROJECT = `INSERT INTO projects (id, name, source_kind, source, default_branch, created_at) VALUES (?, ?, 'path', '/nowhere', 'main', 1)`;
const JOB = `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode, state, priority, rank, max_attempts, created_by, created_at, updated_at) VALUES (?, 'p', ?, 'words', 'agent', 'claude', 'rw', 'queued', 0, 0, 3, 'test', 1, 1)`;
const NAME = 'SELECT name FROM projects WHERE id = ?';

/**
 * A database of its own with every migration, and ways to open it.
 *
 * @param {'sqlite' | 'postgres'} driver - Which one
 * @returns {Promise<AsyncDisposable & { open: (options?: object) =>
 * Store, url: string }>} The database
 */
const database = async driver => {
  if (driver === 'sqlite') {
    const dir = await mkdtempDisposable(join(tmpdir(), 'vespiary-cache-'));
    const path = join(dir.path, 'test.db');
    const bytes = await migratedDatabase();
    await writeFile(path, bytes, { mode: SQLITE_FILE_MODE });

    return {
      url: path,
      open: (options = {}) => openStore({ driver, path, ...options }),
      [Symbol.asyncDispose]: () => dir.remove(),
    };
  }

  const own = await createTestDatabase(String(PG_URL));
  const migrating = openStore({ driver: 'postgres', url: own.url });
  await migrate(migrating);
  await migrating.close();

  return {
    url: own.url,
    open: (options = {}) =>
      openStore({ driver: 'postgres', url: own.url, ...options }),
    [Symbol.asyncDispose]: () => own[Symbol.asyncDispose](),
  };
};

/**
 * In the mode that compares every hit with the database, the database answers,
 * so what is tested here does not happen.
 */
const COMPARING = Boolean(process.env.VESPIARY_TEST_CACHE_VERIFY);

for (const driver of DRIVERS) {
  describe(`read cache of a ${driver} store`, { skip: COMPARING }, () => {
    /** @type {Awaited<ReturnType<typeof database>>} */
    let db;
    /** @type {Store} */
    let store;
    let next = 0;
    /** @returns {CacheStats} What the cache did */
    const numbers = () => /** @type {CacheStats} */ (store.cacheStats());

    before(async () => {
      db = await database(driver);
      store = db.open({ cache: true, announce: true, readers: 2 });
      await store.run(PROJECT, ['p', 'first']);
      await store.run(JOB, ['j', 'the job']);
    });

    after(async () => {
      await store.close();
      await db[Symbol.asyncDispose]();
    });

    /**
     * Reads a query twice as two requests, and says whether the second came
     * from memory.
     *
     * @param {string} sql - The query
     * @param {any[]} [params] - Its parameters
     * @returns {Promise<boolean>} True for a kept answer
     */
    const kept = async (sql, params) => {
      await page(() => store.all(sql, params));
      const { hits } = numbers();
      await page(() => store.all(sql, params));

      return numbers().hits > hits;
    };

    /** @returns {Promise<unknown>} The project's name, as a page reads it */
    const name = async () => {
      const row = await page(() => store.get(NAME, ['p']));

      return row?.name;
    };

    /**
     * Checks whether a second request for a query is answered from memory.
     *
     * @param {boolean} expected - Whether it is
     * @param {string} sql - The query
     * @param {any[]} [params] - Its parameters
     * @returns {Promise<void>}
     */
    const keeps = async (expected, sql, params) => {
      const found = await kept(sql, params);

      assert.equal(found, expected, sql);
    };

    /**
     * Checks the project's name as a page reads it.
     *
     * @param {string} expected - The name
     * @returns {Promise<void>}
     */
    const named = async expected => {
      const got = await name();

      assert.equal(got, expected);
    };

    it('answers a page from memory, and nothing else', async () => {
      await keeps(true, NAME, ['p']);
      const earlier = numbers();
      await store.get(NAME, ['p']);
      await readForPage(() => store.get(NAME, ['p']));
      await page(() => store.tx(tx => tx.get(NAME, ['p'])));
      const now = numbers();

      assert.deepEqual(
        [now.hits, now.misses, now.entries],
        [earlier.hits, earlier.misses, earlier.entries]
      );
    });

    it('is never older than a write, a trigger or a cascade', async () => {
      await name();
      await store.run('UPDATE projects SET name = ? WHERE id = ?', [
        'two',
        'p',
      ]);
      await named('two');

      // A trigger fills job_search, which the insert does not name.
      const titles = () =>
        page(() =>
          store.all('SELECT title FROM job_search ORDER BY title', [])
        );
      const found = await titles();
      await store.run(JOB, [`j${++next}`, `another ${next}`]);
      const more = await titles();
      assert.equal(more.length, found.length + 1);

      // A cascade removes the comments, which the delete does not name.
      await store.run(JOB, ['gone', 'gone']);
      await store.run(
        `INSERT INTO job_comments (id, job_id, author, text, created_at) VALUES ('cg', 'gone', 'a', 'x', 1)`
      );
      const comments = () =>
        page(() =>
          store.all('SELECT id FROM job_comments WHERE job_id = ?', ['gone'])
        );
      const said = await comments();
      await store.run('DELETE FROM jobs WHERE id = ?', ['gone']);
      const left = await comments();
      assert.deepEqual([said.length, left.length], [1, 0]);
    });

    it('forgets everything after a script', async () => {
      await name();
      await store.exec("UPDATE projects SET name = 'scripted' WHERE id = 'p'");
      await named('scripted');
    });

    it('counts a transaction when it commits, not when it is undone', async () => {
      await store.run('UPDATE projects SET name = ? WHERE id = ?', ['a', 'p']);
      await name();
      await assert.rejects(
        store.tx(async tx => {
          await tx.run('UPDATE projects SET name = ?', ['undone']);
          throw new Error('no');
        })
      );
      const { hits } = numbers();
      await named('a');
      assert.equal(numbers().hits, hits + 1);

      await store.tx(async tx => {
        await tx.run('UPDATE projects SET name = ?', ['b']);
        // Not saved yet: a page sees what was.
        const seen = await page(() => readOutside());
        assert.equal(seen, 'a');
      });
      await named('b');
    });

    /**
     * Set below, once: reads the name outside of the running transaction.
     *
     * @type {() => Promise<unknown>}
     */
    let readOutside;

    before(async () => {
      const { AsyncResource } = await import('node:async_hooks');
      readOutside = AsyncResource.bind(async () => {
        if (driver === 'sqlite') {
          return name();
        }

        const row = await store.get(NAME, ['p']);

        return row?.name;
      });
    });

    it('gives each caller a copy', async () => {
      const sql = 'SELECT labels, name FROM projects WHERE id = ?';
      const first = await page(() => store.all(sql, ['p']));
      first[0].name = 'changed by the caller';
      const second = await page(() => store.all(sql, ['p']));
      second[0].name = 'again';

      if (driver === 'postgres') {
        second[0].labels.push('mine');
      }

      const third = await page(() => store.all(sql, ['p']));
      assert.notEqual(third[0].name, 'again');
      assert.notEqual(third[0].name, 'changed by the caller');

      if (driver === 'postgres') {
        assert.deepEqual(third[0].labels, []);
      }
    });

    it('never keeps rights, secrets, searches or the time', async () => {
      for (const sql of [
        'SELECT * FROM people',
        'SELECT * FROM access_groups',
        'SELECT * FROM api_tokens',
        'SELECT * FROM web_sessions',
        'SELECT * FROM webauthn_credentials',
        'SELECT * FROM secrets',
        'SELECT * FROM accounts',
        'SELECT * FROM approvals',
        'SELECT * FROM settings',
        'SELECT * FROM kv',
        'SELECT * FROM requests',
        'SELECT * FROM replies',
        'SELECT * FROM web_chat_messages',
        'SELECT * FROM events',
        'SELECT j.id FROM jobs j JOIN people p ON p.id = j.requester_id',
        'SELECT id FROM jobs WHERE project_id IN (SELECT id FROM approvals)',
        "SELECT id FROM jobs WHERE title LIKE '%job%'",
        'SELECT id FROM jobs ORDER BY random()',
        driver === 'sqlite'
          ? "SELECT id FROM jobs WHERE created_at < unixepoch('now')"
          : 'SELECT id FROM jobs WHERE created_at < EXTRACT(EPOCH FROM now())',
      ]) {
        await keeps(false, sql);
      }

      for (const table of CACHED_TABLES) {
        await keeps(true, `SELECT COUNT(*) AS n FROM ${table}`);
      }
    });

    it('takes no large result, and no more than its bounds', async () => {
      await store.run('UPDATE jobs SET prompt = ? WHERE id = ?', [
        'x'.repeat(600_000),
        'j',
      ]);
      await keeps(false, 'SELECT prompt FROM jobs');

      for (let i = 0; i < 5100; i++) {
        await page(() =>
          store.get('SELECT id FROM jobs WHERE id = ?', [`${i}`])
        );
      }

      assert.ok(numbers().entries <= 5000);
    });

    it('sees what another process wrote', async () => {
      await name();

      if (driver === 'sqlite') {
        const other = new DatabaseSync(db.url);
        other.exec("UPDATE projects SET name = 'by hand' WHERE id = 'p'");
        other.close();
        await named('by hand');

        return;
      }

      // A tool of Vespiary's: it comes, says so, writes and goes.
      const tool = db.open({ announce: true });
      await tool.run("UPDATE projects SET name = 'by a tool' WHERE id = 'p'");
      await tool.close();
      await delay(200);
      await named('by a tool');
    });

    it(
      'is off while others are connected or another server leads',
      { skip: driver === 'sqlite' },
      async () => {
        await name();
        const other = db.open();
        await other.run("UPDATE projects SET name = 'beside' WHERE id = 'p'");
        await named('beside');
        await keeps(false, NAME, ['p']);
        assert.equal(
          numbers().off,
          'other connections are open to this database'
        );
        await other.close();
        // It looks again after a second.
        await delay(1200);
        await keeps(true, NAME, ['p']);
        assert.equal(numbers().off, null);

        for (const [id, role] of [
          ['me', 'standalone'],
          ['node', 'satellite'],
        ]) {
          await store.run(
            `INSERT INTO nodes (id, name, role, version, started_at, last_seen_at) VALUES (?, ?, ?, '1', 1, ?)`,
            [id, id, role, Date.now()]
          );
        }

        await keeps(true, NAME, ['p']);
        await store.run(
          `INSERT INTO nodes (id, name, role, version, started_at, last_seen_at) VALUES ('two', 'two', 'member', '1', 1, ?)`,
          [Date.now()]
        );
        await keeps(false, NAME, ['p']);
        assert.equal(numbers().off, 'another server uses this database');
        await store.run("DELETE FROM nodes WHERE id = 'two'");
        await delay(1200);
        await keeps(true, NAME, ['p']);
      }
    );

    it('is not there when switched off', async () => {
      const plain = db.open();

      try {
        assert.equal(plain.cacheStats(), null);
      } finally {
        await plain.close();
      }
    });
  });
}

describe(
  'read cache of a postgres role without rights of its own',
  { skip: COMPARING || !PG_URL },
  () => {
    it('is off while another role is connected, whose type it cannot see', async () => {
      await using own = await createTestDatabase(String(PG_URL), {
        plainRole: true,
      });
      const store = openStore({
        driver: 'postgres',
        url: own.url,
        cache: true,
        announce: true,
      });
      await migrate(store);
      await store.run(PROJECT, ['p', 'first']);
      const read = () => page(() => store.get(NAME, ['p']));
      await read();
      await read();
      const alone = store.cacheStats();
      // Another tool, as an administrator: it stays and says nothing.
      const other = openStore({ driver: 'postgres', url: own.adminUrl });
      await other.run("UPDATE projects SET name = 'beside' WHERE id = 'p'");
      const row = await read();
      const beside = store.cacheStats();
      await other.close();
      await store.close();

      assert.equal(alone?.hits, 1);
      assert.equal(row?.name, 'beside');
      assert.equal(beside?.off, 'other connections are open to this database');
    });
  }
);

/**
 * A read whose answer the test gives when it likes.
 *
 * @returns {{ load: () => Promise<any>, asked: Promise<unknown>,
 * answer: (name: string) => void }} The read
 */
const slow = () => {
  const asked = Promise.withResolvers();
  const reply = Promise.withResolvers();

  return {
    load: () => {
      asked.resolve(undefined);

      return reply.promise;
    },
    asked: asked.promise,
    answer: name => reply.resolve([{ name }]),
  };
};

describe('read cache, the order of things', () => {
  it('has decided for every table whether it is kept', () => {
    // `copy.test.mjs` holds these lists against the schema of both databases,
    // so a new table has to be named here or in `CACHED_TABLES`.
    const every = [...TABLES.map(({ name }) => name), ...DERIVED_TABLES];
    const never = `access_groups accounts api_tokens approval_messages approvals
      audit audit_counter board_cards boards events file_remotes git_accounts git_links git_mappings
      git_profiles installation_history integration_cache issue_deliveries
      job_personal_context job_prompts_config job_prompts_data
      job_prompts_docsize job_prompts_idx job_waits kv leases link_codes
      memories memory_jobs memory_versions people push_devices
      registration_invites replies requests review_followup_aliases
      review_followups runner_messages runner_pools runner_slots
      schema_migrations secrets settings setup_state source_writes
      standing_approvals task_goals tasks token_activity token_holds token_marks
      token_sources tunnel_sessions
      web_chat_conversations
      web_chat_messages web_chat_reads web_chat_uploads web_sessions
      webauthn_credentials`.split(/\s+/);

    assert.deepEqual(
      every.filter(name => !CACHED_TABLES.has(name)).toSorted(),
      never.toSorted()
    );
  });

  /** @type {Store} */
  let catalog;

  before(async () => {
    catalog = openStore({ driver: 'sqlite', path: ':memory:' });
    await migrate(catalog);
  });

  after(() => catalog.close());

  const SQL = 'SELECT name FROM projects';
  const READ = { kind: /** @type {const} */ ('all'), sql: SQL };
  const WRITE = {
    kind: /** @type {const} */ ('run'),
    sql: 'UPDATE projects SET name = ?',
  };

  /** @returns {ReturnType<typeof createReadCache>} A cache, alone */
  const alone = (options = {}) =>
    createReadCache({
      driver: 'sqlite',
      catalog: () => catalog,
      confirm: () => Promise.resolve(true),
      ...options,
    });

  /**
   * What a page gets, the database holding `name`.
   *
   * @param {ReturnType<typeof createReadCache>} cache - The cache
   * @param {string} name - What a read of the database returns now
   * @returns {Promise<string>} The name the page got
   */
  const get = async (cache, name) => {
    const rows = await page(() =>
      cache.read(READ, () => Promise.resolve([{ name }]))
    );

    return rows[0].name;
  };

  /**
   * Ways a write reaches the database, with something done while it is there.
   *
   * @type {[string, (cache: ReturnType<typeof createReadCache>, between:
   * () => Promise<void>) => Promise<void>][]}
   */
  const writes = [
    [
      'a statement',
      (cache, between) => cache.written(WRITE, async () => between()),
    ],
    [
      'a commit',
      async (cache, between) => {
        const changes = cache.transaction();
        changes.note(WRITE);
        const committed = changes.committing();
        await between();
        committed();
      },
    ],
  ];

  /**
   * Checks what a page gets, the database holding `name`.
   *
   * @param {ReturnType<typeof createReadCache>} cache - The cache
   * @param {string} name - What a read of the database returns now
   * @param {string} expected - What the page must get
   * @returns {Promise<void>}
   */
  const reads = async (cache, name, expected) => {
    const got = await get(cache, name);

    assert.equal(got, expected, name);
  };

  for (const [when, write] of writes) {
    it(`does not keep a read that ${when} overtook`, async () => {
      const cache = alone();
      await get(cache, 'first');
      await cache.written(WRITE, async () => {});
      const read = slow();
      const answered = page(() => cache.read(READ, read.load));
      // A read answered from memory never asks, and must fail, not hang.
      await Promise.race([read.asked, answered]);
      await write(cache, async () => {});
      read.answer('from before the commit');
      await answered;

      await reads(cache, 'new', 'new');
    });

    it(`neither keeps nor answers while ${when} is under way`, async () => {
      const cache = alone();
      await get(cache, 'first');
      await write(cache, async () => {
        await reads(cache, 'during', 'during');
        await reads(cache, 'still during', 'still during');
      });

      await reads(cache, 'after', 'after');
    });
  }

  it('keeps nothing of a statement it cannot follow', async () => {
    const cache = alone();
    await get(cache, 'first');
    await cache.written(
      { kind: 'run', sql: "UPDATE projects SET name = E'x'" },
      async () => {}
    );
    await reads(cache, 'second', 'second');
    await cache.written(
      { kind: 'run', sql: 'PRAGMA optimize' },
      async () => {}
    );
    await reads(cache, 'third', 'third');
  });

  it('asks the database nothing more for a statement that reads no table', async () => {
    let asked = 0;
    const cache = createReadCache({
      driver: 'postgres',
      catalog: () => {
        asked += 1;
        throw new Error('not for this statement');
      },
      confirm: async () => true,
    });
    await page(() =>
      cache.read({ kind: 'get', sql: 'SELECT 1 AS ok' }, async () => ({
        ok: 1,
      }))
    );

    assert.equal(asked, 0);
  });

  it('keeps what it has over a script that only instructs the planner', async () => {
    const cache = alone();
    await get(cache, 'first');
    await cache.written(
      {
        kind: 'exec',
        sql: 'SET LOCAL enable_nestloop=off; SET LOCAL enable_mergejoin TO DEFAULT',
      },
      async () => {}
    );
    await reads(cache, 'second', 'first');
    await cache.written(
      { kind: 'exec', sql: 'SET LOCAL enable_seqscan=off; DELETE FROM jobs' },
      async () => {}
    );
    await reads(cache, 'third', 'third');
  });

  it('stays off while held, and after a write too late to follow', async () => {
    const cache = alone();
    const changes = cache.transaction();
    changes.committing()();
    await get(cache, 'first');
    changes.note(WRITE);
    await reads(cache, 'second', 'second');
    await reads(cache, 'third', 'third');
  });

  for (const [answer, times] of [
    [true, 1],
    [false, 1],
    [undefined, 3],
  ]) {
    it(`looks for others ${times} times for a request told ${answer}`, async () => {
      let looks = 0;
      const cache = alone({
        confirm: () => {
          looks += 1;

          return Promise.resolve(answer);
        },
      });
      const statements = ['name', 'id', 'source'].map(column => ({
        kind: /** @type {const} */ ('all'),
        sql: `SELECT ${column} FROM projects`,
      }));

      /**
       * Reads all three in one request.
       *
       * @returns {Promise<void>}
       */
      const request = () =>
        page(async () => {
          for (const statement of statements) {
            await cache.read(statement, () => Promise.resolve([]));
          }
        });

      // It looks once before it first keeps something.
      await request();
      assert.equal(looks, 1);
      // Then only to answer from memory, and once for a request at most.
      looks = 0;
      await request();
      assert.equal(looks, times);
    });
  }

  it('holds no more bytes than its bound, the least used going first', () => {
    const shelf = createShelf();
    const entry = {
      result: [],
      bytes: STORE_CACHE_ENTRY_BYTES,
      since: { epoch: 0, sequence: 0, at: 0 },
      tables: ['jobs'],
    };
    const fit = STORE_CACHE_BYTES / STORE_CACHE_ENTRY_BYTES;

    for (let i = 0; i < fit; i++) {
      shelf.set(`${i}`, entry);
    }

    // Used again, so the second is now the least lately used.
    shelf.get('0');
    shelf.set('more', entry);

    assert.deepEqual(shelf.size(), {
      entries: fit,
      bytes: STORE_CACHE_BYTES,
    });
    assert.equal(shelf.get('1'), undefined);
    assert.ok(shelf.get('0'));
  });

  it('writes down, in tests, a kept answer the database has not', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vespiary-v-'));
    const file = join(dir.path, 'differences');
    const cache = alone({ verify: file });
    const read = (/** @type {string} */ name) =>
      cache.read(READ, () => Promise.resolve([{ name }]));

    const got = [];

    // The third finds it changed with nobody told: the database answers, and
    // it is noted.
    for (const name of ['one', 'one', 'two']) {
      const rows = await read(name);
      got.push(rows);
      // The comparison runs beside the read.
      await delay(10);
    }

    assert.deepEqual(got, [
      [{ name: 'one' }],
      [{ name: 'one' }],
      [{ name: 'two' }],
    ]);
    const noted = await readFile(file, 'utf8');
    assert.equal(noted.trim().split('\n').length, 1);
    assert.match(noted, /"one".*"two"/);
  });
});
