import assert from 'node:assert/strict';
import { mkdtempDisposable, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Client } from 'pg';

import { createSecrets } from '#core/secrets.mjs';
import { openSealed, SEALED_COLUMNS } from '#services/sealed-values.mjs';
import { fillEveryTable } from '#test/every-table.mjs';
import { createTestServices, TEST_KEY } from '#test/services.mjs';
import { createTestStore, DRIVERS, PG_URL } from '#test/stores.mjs';

import { SNAPSHOT } from '../constants.mjs';
import { readColumns } from '../copy-schema.mjs';
import { DERIVED_TABLES, SEEDED_TABLES, TABLES } from '../copy-tables.mjs';
import { copySnapshot as copy, copyStore } from '../copy.mjs';
import { openStore } from '../index.mjs';

/** @import { Store } from '#store/types.d.ts' */
/** @import { TestServices, TestStore } from '#test/types.d.ts' */

const PG = { skip: !PG_URL && 'VESPIARY_TEST_PG_URL is not set' };

/**
 * @param {any} value - Parsed JSON
 * @returns {any} With sorted keys
 */
const sorted = value => {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map(key => [key, sorted(value[key])])
  );
};

/**
 * Everything a store holds, the same for both databases.
 *
 * @param {Store} store - The store
 * @returns {Promise<Record<string, string[]>>} Its rows by table, sorted
 */
const contents = async store => {
  /** @type {Record<string, string[]>} */
  const tables = {};
  for (const { name, columns, json } of TABLES) {
    const rows = await store.all(`SELECT * FROM ${name}`);
    tables[name] = rows
      .map(row =>
        JSON.stringify(
          columns.map(column => {
            const value = row[column];
            if (value instanceof Uint8Array) {
              return Buffer.from(value).toString('hex');
            }
            if (value === null || !json.includes(column)) {
              return value;
            }
            return sorted(
              typeof value === 'string' ? JSON.parse(value) : value
            );
          })
        )
      )
      .toSorted();
  }
  return tables;
};

/**
 * @param {Store} store - The store
 * @returns {Promise<string[]>} The names of its tables
 */
const tablesOf = async store => {
  const columns = await readColumns(store);
  return [...columns.keys()];
};

describe('the table list of a copy', () => {
  for (const driver of DRIVERS) {
    it(`names every table and column of a migrated ${driver} store`, async () => {
      await using test = await createTestStore(driver);
      const found = await readColumns(test.store);
      const listed = new Set(TABLES.map(table => table.name));
      const unlisted = [...found.keys()].filter(
        name => !listed.has(name) && !DERIVED_TABLES.includes(name)
      );

      assert.deepEqual(
        unlisted,
        [],
        'add a new table to store/copy-tables.mjs, after those it refers to, and rows for it to fixtures/every-table.mjs'
      );
      for (const { name, columns } of TABLES) {
        assert.deepEqual(
          found.get(name)?.toSorted(),
          columns.toSorted(),
          `${name}: name every column in store/copy-tables.mjs`
        );
      }
      if (driver === 'postgres') {
        const rows = await test.store.all(
          "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() AND data_type IN ('json', 'jsonb')"
        );
        for (const row of rows) {
          const table = TABLES.find(({ name }) => name === row.table_name);
          assert.ok(
            !table || table.json.includes(row.column_name),
            `${row.table_name}.${row.column_name} holds JSON`
          );
        }
      }
    });
  }

  it('puts a table after those its rows refer to, and itself apart', async () => {
    await using test = await createTestStore('sqlite');
    const names = TABLES.map(table => table.name);
    for (const [place, { name, later }] of TABLES.entries()) {
      const references = await test.store.all(
        `PRAGMA foreign_key_list(${name})`
      );
      for (const reference of references) {
        if (reference.table === name) {
          assert.equal(reference.from, later, `${name}.${reference.from}`);
        } else {
          assert.ok(
            names.indexOf(reference.table) < place,
            `${name} comes after ${reference.table}`
          );
        }
      }
    }
  });

  it('names the tables that the migrations put rows into', async () => {
    await using test = await createTestStore('sqlite');
    const filled = [];
    for (const { name } of TABLES) {
      const row = await test.store.get(
        `SELECT 1 AS found FROM ${name} LIMIT 1`
      );
      if (row) {
        filled.push(name);
      }
    }

    assert.deepEqual(
      filled.filter(name => !SEEDED_TABLES.includes(name)),
      []
    );
  });

  it('names every column that holds something sealed', () => {
    const sealed = TABLES.flatMap(({ name, columns }) =>
      columns
        .filter(column => /sealed|ciphertext/.test(column))
        .map(column => `${name}.${column}`)
    );

    assert.deepEqual(sealed.toSorted(), SEALED_COLUMNS.toSorted());
  });
});

describe('copying a store', () => {
  /** @type {TestServices} */
  let filled;
  /** @type {Awaited<ReturnType<typeof contents>>} */
  let original;

  before(async () => {
    filled = await createTestServices();
    const empty = await fillEveryTable(filled);

    assert.deepEqual(empty, [], 'fixtures/every-table.mjs fills every table');
    original = await contents(filled.store);
  });

  after(async () => {
    await filled.cleanup();
  });

  /**
   * A copy of the filled store that a test may change.
   *
   * @returns {Promise<TestStore>} The copy
   */
  const changed = async () => {
    const test = await createTestStore('sqlite', { migrate: false });
    await copy(filled.store, test.store);
    return test;
  };

  it('carries every table from SQLite to SQLite, and opens what is sealed', async () => {
    await using target = await createTestStore('sqlite', { migrate: false });
    const report = await copy(filled.store, target.store);
    const read = await contents(target.store);
    const sealed = await openSealed(target.store, createSecrets(TEST_KEY));

    assert.deepEqual(read, original);
    assert.deepEqual(report.cleaned, []);
    assert.deepEqual(report.left, []);
    assert.deepEqual(sealed.unreadable, []);
    assert.ok(sealed.opened > 10, `${sealed.opened} values opened`);

    const other = await openSealed(
      target.store,
      createSecrets(Buffer.alloc(32, 9))
    );

    assert.equal(other.opened, 0);
    assert.equal(other.unreadable.length, sealed.opened);
  });

  it(
    'carries every table to PostgreSQL, between two, and back',
    PG,
    async () => {
      await using first = await createTestStore('postgres', { migrate: false });
      await using second = await createTestStore('postgres', {
        migrate: false,
      });
      await using back = await createTestStore('sqlite', { migrate: false });

      await copy(filled.store, first.store);
      await copy(first.store, second.store);
      await copy(second.store, back.store);

      const inPostgres = await contents(second.store);
      const read = await contents(back.store);
      const sealed = await openSealed(back.store, createSecrets(TEST_KEY));
      const found = await back.store.get(
        'SELECT COUNT(*) AS n FROM job_search s JOIN jobs j ON j.id = s.job_id WHERE s.title = lower(j.title)'
      );
      const jobs = await back.store.get('SELECT COUNT(*) AS n FROM jobs');

      assert.deepEqual(inPostgres, original);
      assert.deepEqual(read, original);
      assert.deepEqual(sealed.unreadable, []);
      assert.equal(found?.n, jobs?.n);
    }
  );

  for (const driver of DRIVERS) {
    it(`numbers new rows and audit entries on in ${driver}`, async () => {
      await using target = await createTestStore(driver, { migrate: false });
      const given = await filled.store.get(
        "SELECT seq FROM sqlite_sequence WHERE name = 'events'"
      );
      await copy(filled.store, target.store);

      await target.store.run(
        "INSERT INTO events (at, type, node_id) VALUES (9, 'x', 'n1')"
      );
      await target.store.run(
        "INSERT INTO audit (id, at, actor, via, action) VALUES ('new', 9, 'a', 'cli', 'account.update')"
      );
      const event = await target.store.get('SELECT MAX(id) AS id FROM events');
      const entry = await target.store.get(
        "SELECT publication, (SELECT published FROM audit_counter) AS published FROM audit WHERE id = 'new'"
      );
      const repeated = await target.store.get(
        "SELECT publication FROM installation_history WHERE id = 'new'"
      );

      assert.equal(Number(event?.id), Number(given?.seq) + 1);
      assert.equal(Number(entry?.publication), Number(entry?.published));
      assert.equal(Number(repeated?.publication), Number(entry?.publication));
    });

    it(`keeps nothing of a rehearsal or a failure in ${driver}`, async () => {
      await using target = await createTestStore(driver, { migrate: false });

      const report = await copy(filled.store, target.store, { rehearse: true });
      const rehearsed = await tablesOf(target.store);

      await assert.rejects(
        copy(filled.store, target.store, {
          finish: async () => {
            throw new Error('the last step fails');
          },
        }),
        /the last step fails/
      );
      const failed = await tablesOf(target.store);

      assert.ok((report.rows.jobs ?? 0) > 1);
      assert.deepEqual(rehearsed, []);
      assert.deepEqual(failed, []);
    });

    it(`refuses a ${driver} database that has data`, async () => {
      await using target = await createTestStore(driver);
      await target.store.run(
        "INSERT INTO leases (name, holder, epoch, expires_at) VALUES ('leader', 'n9', 3, 1)"
      );

      await assert.rejects(copy(filled.store, target.store), /not empty/);

      const row = await target.store.get('SELECT holder FROM leases');

      assert.equal(row?.holder, 'n9');
    });
  }

  it('refuses a column it does not know, which a copy would lose', async () => {
    await using source = await changed();
    await using target = await createTestStore('sqlite', { migrate: false });
    await source.store.exec('ALTER TABLE jobs ADD COLUMN later_column TEXT');

    await assert.rejects(copy(source.store, target.store), /later_column/);
  });

  it('refuses a database of an older or a newer version', async () => {
    await using source = await changed();
    await using target = await createTestStore('sqlite', { migrate: false });
    await source.store.run(
      "INSERT INTO schema_migrations (id, applied_at) VALUES ('999_future', 1)"
    );

    await assert.rejects(copy(source.store, target.store), /newer version/);

    await source.store.run(
      "DELETE FROM schema_migrations WHERE id IN ('999_future', '001_initial')"
    );

    await assert.rejects(copy(source.store, target.store), /older version/);
  });

  it('names the row a database refuses, and leaves it empty', PG, async () => {
    await using source = await changed();
    await using target = await createTestStore('postgres', { migrate: false });
    await source.store.run(
      "UPDATE jobs SET attempts = 'many' WHERE id = (SELECT MAX(id) FROM jobs)"
    );
    const last = await source.store.get('SELECT MAX(id) AS id FROM jobs');

    await assert.rejects(
      copy(source.store, target.store),
      error =>
        error instanceof Error && error.message.includes(`jobs ${last?.id}`)
    );
    const left = await tablesOf(target.store);

    assert.deepEqual(left, []);
  });

  it(
    'cleans NUL and half characters out of text, and lists them',
    PG,
    async () => {
      await using source = await changed();
      await using target = await createTestStore('postgres', {
        migrate: false,
      });
      const { store } = source;
      const rows = await store.all('SELECT id FROM jobs ORDER BY id LIMIT 3');
      const [first, second, third] = rows.map(row => row.id);
      await store.run(
        "UPDATE jobs SET result_summary = 'do' || char(0) || 'ne' WHERE id = ?",
        [first]
      );
      await store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
        '{"a\\u0000":"b\\u0000c","d":"cut \\ud83d","e":"\\ud83d\\ude00"}',
        second,
      ]);
      // A backslash before the u is text, not a NUL.
      await store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
        '{"pattern":"\\\\u0000"}',
        third,
      ]);

      // A TEXT column that queries read as JSON.
      await store.run('UPDATE review_followups SET finding = ?', [
        '{"title":"a\\u0000b"}',
      ]);

      const report = await copy(store, target.store);
      const finding = await target.store.get(
        "SELECT CAST(finding AS json) ->> 'title' AS title FROM review_followups"
      );
      const stored = await target.store.all(
        'SELECT result_summary, metadata FROM jobs ORDER BY id LIMIT 3'
      );

      assert.deepEqual(report.cleaned.toSorted(), [
        `jobs ${first} result_summary`,
        `jobs ${second} metadata`,
        'review_followups rf_1 finding',
      ]);
      assert.equal(finding?.title, 'ab');
      assert.equal(stored[0]?.result_summary, 'done');
      assert.deepEqual(stored[1]?.metadata, {
        a: 'bc',
        d: 'cut �',
        e: '😀',
      });
      assert.deepEqual(stored[2]?.metadata, { pattern: '\\u0000' });
    }
  );

  const strict = {
    'a token hash': "UPDATE api_tokens SET token_hash = 'a' || char(0)",
    'the audit log': `UPDATE audit SET data = '{"x":"\\u0000"}'`,
    'a sealed value': `UPDATE kv SET value = value || char(0) WHERE value LIKE 'sealed:%'`,
    'a secret': "UPDATE secrets SET label = 'x' || char(0)",
  };
  for (const [what, change] of Object.entries(strict)) {
    it(`stops at a NUL in ${what}`, PG, async () => {
      await using source = await changed();
      await using target = await createTestStore('postgres', {
        migrate: false,
      });
      await source.store.run(change);

      await assert.rejects(
        copy(source.store, target.store),
        /must not be changed/
      );
      const left = await tablesOf(target.store);

      assert.deepEqual(left, []);
    });
  }

  it(
    'backs PostgreSQL up into one SQLite file with all of it',
    PG,
    async () => {
      await using pg = await createTestStore('postgres', { migrate: false });
      await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-copy-'));
      const file = join(dir.path, 'copy.db');
      await copy(filled.store, pg.store);
      await writeFile(file, '', { mode: 0o600 });

      await pg.store.backup(file);

      const info = await stat(file);
      const beside = await readdir(dir.path);
      const store = openStore({ driver: 'sqlite', path: file });
      const read = await contents(store);
      await store.close();

      assert.equal(info.mode & 0o777, 0o600);
      assert.deepEqual(beside, ['copy.db']);
      assert.deepEqual(read, original);
    }
  );

  it(
    'reads PostgreSQL at one moment, whatever is written meanwhile',
    PG,
    async () => {
      await using pg = await createTestStore('postgres', { migrate: false });
      await using target = await createTestStore('sqlite', { migrate: false });
      await copy(filled.store, pg.store);
      const own = await pg.store.get('SELECT current_schema() AS name');
      // Another program on the database, connected before the copy begins.
      const other = new Client({ connectionString: PG_URL });
      await other.connect();

      await pg.store.tx(async () => {
        await pg.store.get('SELECT 1 FROM jobs LIMIT 1');
        await other.query(`DELETE FROM ${own?.name}.web_chat_reads`);
        await copyStore(pg.store, target.store);
      }, SNAPSHOT);
      await other.end();

      const copied = await target.store.get(
        'SELECT COUNT(*) AS n FROM web_chat_reads'
      );
      const left = await pg.store.get(
        'SELECT COUNT(*) AS n FROM web_chat_reads'
      );

      assert.equal(copied?.n, 1);
      assert.equal(left?.n, 0);
    }
  );

  it('copies a store of the size of an owner in reasonable time', async t => {
    await using large = await createTestServices();
    await fillEveryTable(large, { series: 600 });

    for (const driver of DRIVERS) {
      await using target = await createTestStore(driver, { migrate: false });
      const began = performance.now();
      const report = await copy(large.store, target.store);
      const rows = Object.values(report.rows).reduce((sum, n) => sum + n, 0);
      t.diagnostic(
        `sqlite to ${driver}: ${rows} rows in ${Math.round(performance.now() - began)} ms`
      );
      assert.ok((report.rows.jobs ?? 0) > 2000);
    }
  });
});
