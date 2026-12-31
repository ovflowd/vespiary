import assert from 'node:assert/strict';
import {
  chmod,
  mkdtempDisposable,
  open,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { hasErrorCode } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { isStoreAway } from '#store/errors.mjs';
import {
  findSqliteShell,
  runSqlitePeer,
  runSqliteShell,
  startSqliteChurn,
} from '#test/sqlite-peer.mjs';
import { createTestStore } from '#test/stores.mjs';

import { openStore } from '../index.mjs';
import {
  checkSqliteCopy,
  inspectSqliteFiles,
  restrictSqliteFiles,
  sqliteFiles,
} from '../sqlite-files.mjs';

/** @import { Queryable } from '../types.d.ts' */

const LINUX = process.platform === 'linux';
const SQLITE_BUSY = 5;
const HELD = { deleted: [], unlocked: [] };
const COUNT = "SELECT count(*) AS n FROM kv WHERE namespace = 'test'";
// While other processes opened and closed databases, reading /proc/locks
// missed a lock of ours in up to one check in 50.
const CHURNS = 4;
const CHECKS_UNDER_CHURN = 500;
const shell = await findSqliteShell();

/**
 * Writes one test row.
 *
 * @param {Queryable} db - Where to write
 * @param {string} key - The row's key
 * @returns {Promise<void>}
 */
const put = async (db, key) => {
  await db.run(
    "INSERT INTO kv (namespace, key, value, updated_at) VALUES ('test', ?, '1', 0)",
    [key]
  );
};

/**
 * The test rows another process sees.
 *
 * @param {string} path - The database
 * @returns {Promise<number>} How many there are
 */
const peerCount = async path => {
  const outcome = await runSqlitePeer(path, 'read', COUNT);

  assert.ok(outcome.ok, outcome.message);

  return Number(outcome.rows?.[0]?.n);
};

/**
 * Whether -wal and -shm are still on disk.
 *
 * @param {string} path - The database
 * @returns {Promise<boolean[]>} One flag per file
 */
const walFilesExist = async path => {
  const [, wal, shm] = sqliteFiles(path);
  const walExists = await pathExists(wal);
  const shmExists = await pathExists(shm);

  return [walExists, shmExists];
};

describe("a SQLite store's hold on its files", { skip: !LINUX }, () => {
  it('locks the database and -shm from the start, through writes and a checkpoint', async () => {
    await using test = await createTestStore('sqlite');
    const { store } = test;
    const opened = await store.inspectFiles();

    assert.deepEqual(opened, HELD);

    await put(store, 'a');
    await store.tx(async db => put(db, 'b'));
    await store.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    await store.get(COUNT);

    const used = await store.inspectFiles();

    assert.deepEqual(used, HELD);
  });

  it('sees the locks a descriptor of its own process drops, and a file deleted under it', async () => {
    await using test = await createTestStore('sqlite');
    const path = String(test.path);
    const [, wal, shm] = sqliteFiles(path);

    // What chmodNoFollow did to every file it was given: open, fchmod, close.
    {
      await using handle = await open(shm, 'r');

      await handle.chmod(0o600);
    }

    const dropped = await test.store.inspectFiles();

    assert.deepEqual(dropped, { deleted: [], unlocked: ['test.db-shm'] });

    await rm(wal);

    const deleted = await test.store.inspectFiles();

    assert.deepEqual(deleted, {
      deleted: ['test.db-wal'],
      unlocked: ['test.db-shm'],
    });
  });

  it('follows a symlink to the database, and has nothing to say on one it has not open', async () => {
    await using test = await createTestStore('sqlite');
    const path = String(test.path);
    const link = join(path, '..', 'link.db');
    const other = join(path, '..', 'other.db');

    await symlink(path, link);
    await writeFile(other, '');

    const linked = await inspectSqliteFiles(link);
    const unopened = await inspectSqliteFiles(other);

    assert.deepEqual(linked, HELD);
    assert.equal(unopened, null);

    {
      await using handle = await open(`${path}-shm`, 'r');

      await handle.chmod(0o600);
    }

    const dropped = await inspectSqliteFiles(link);

    assert.deepEqual(dropped, { deleted: [], unlocked: ['test.db-shm'] });
  });

  it('sees the locks it holds while other processes take and drop theirs', async () => {
    await using test = await createTestStore('sqlite');
    await using _churn = await startSqliteChurn(
      join(String(test.path), '..'),
      CHURNS
    );

    for (let check = 0; check < CHECKS_UNDER_CHURN; check++) {
      const files = await test.store.inspectFiles();

      assert.deepEqual(files, HELD, `check ${check}`);
    }
  });

  it('tightens the modes of all three files by path, keeping its locks', async () => {
    await using test = await createTestStore('sqlite');
    const path = String(test.path);

    for (const file of sqliteFiles(path)) {
      await chmod(file, 0o660);
    }

    restrictSqliteFiles(path);

    for (const file of sqliteFiles(path)) {
      const info = await stat(file);

      assert.equal(info.mode & 0o777, 0o600, file);
    }

    const files = await test.store.inspectFiles();

    assert.deepEqual(files, HELD);
    assert.doesNotThrow(() =>
      restrictSqliteFiles(join(path, '..', 'missing.db'))
    );
  });

  it('tightens files a looser umask left behind when it opens them', async () => {
    await using test = await createTestStore('sqlite');
    const path = String(test.path);

    for (const file of sqliteFiles(path)) {
      await chmod(file, 0o660);
    }

    // A second connection: SQLite shares the first one's locks with it.
    const again = openStore({ driver: 'sqlite', path });

    try {
      await again.get('SELECT 1');

      for (const file of sqliteFiles(path)) {
        const info = await stat(file);

        assert.equal(info.mode & 0o777, 0o600, file);
      }
    } finally {
      await again.close();
    }

    const files = await test.store.inspectFiles();

    assert.deepEqual(files, HELD, "closing it kept the first one's locks");
  });

  it('makes another process wait while it writes', async () => {
    await using test = await createTestStore('sqlite');
    const path = String(test.path);

    const outcome = await test.store.tx(async db => {
      await put(db, 'held');

      return runSqlitePeer(path, 'write');
    });

    assert.equal(outcome.ok, false);
    assert.equal(outcome.errcode, SQLITE_BUSY, outcome.message);

    const after = await runSqlitePeer(path, 'write');

    assert.equal(after.ok, true, after.message);
  });

  it('keeps -wal and -shm, and its writes, when another program reads and exits', async () => {
    await using test = await createTestStore('sqlite');
    const path = String(test.path);

    await put(test.store, 'before');

    const before = await peerCount(path);
    const left = await walFilesExist(path);

    assert.equal(before, 1);
    assert.deepEqual(left, [true, true]);

    await put(test.store, 'after');

    const after = await peerCount(path);
    const files = await test.store.inspectFiles();

    assert.equal(after, 2);
    assert.deepEqual(files, HELD);
  });

  it(
    'survives the sqlite3 shell, read-only or not',
    { skip: shell ? false : 'no sqlite3 on PATH' },
    async () => {
      await using test = await createTestStore('sqlite');
      const path = String(test.path);
      const sqlite3 = String(shell);

      await put(test.store, 'one');

      const readOnly = await runSqliteShell(sqlite3, [
        '-readonly',
        path,
        COUNT,
      ]);
      const readWrite = await runSqliteShell(sqlite3, [path, COUNT]);
      const left = await walFilesExist(path);

      assert.deepEqual([readOnly, readWrite], ['1', '1']);
      assert.deepEqual(left, [true, true]);

      await put(test.store, 'two');

      const seen = await runSqliteShell(sqlite3, ['-readonly', path, COUNT]);
      const files = await test.store.inspectFiles();

      assert.equal(seen, '2');
      assert.deepEqual(files, HELD);
    }
  );
});

describe('a SQLite backup', () => {
  it('copies the database through the store, checked and with the mode of the empty file it fills', async () => {
    await using test = await createTestStore('sqlite');
    const copy = join(String(test.path), '..', 'copy.db');

    await put(test.store, 'kept');
    await writeFile(copy, '', { mode: 0o600 });
    await test.store.backup(copy);

    const db = new DatabaseSync(copy, { readOnly: true });
    const rows = db.prepare(COUNT).all();

    db.close();

    const info = await stat(copy);

    assert.equal(rows[0]?.n, 1);
    assert.equal(info.mode & 0o777, 0o600);

    if (LINUX) {
      const files = await test.store.inspectFiles();

      assert.deepEqual(files, HELD);
    }
  });

  it('refuses a file with something in it, and a transaction', async () => {
    await using test = await createTestStore('sqlite');
    const taken = join(String(test.path), '..', 'taken.db');

    await writeFile(taken, 'not a database');
    await assert.rejects(
      test.store.backup(taken),
      /output file already exists|not a database/
    );

    const kept = await readFile(taken, 'utf8');

    assert.equal(kept, 'not a database');
    await assert.rejects(
      test.store.tx(() => test.store.backup(`${taken}.2`)),
      error => hasErrorCode(error, 'E_CONFLICT')
    );
  });

  it('fails when a PostgreSQL store does not answer', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-backup-'));
    const postgres = openStore({
      driver: 'postgres',
      url: 'postgres://127.0.0.1:1/none',
    });

    try {
      await assert.rejects(
        postgres.backup(join(dir.path, 'copy.db')),
        isStoreAway
      );
    } finally {
      await postgres.close();
    }
  });

  it('refuses a damaged copy', async () => {
    await using test = await createTestStore('sqlite');
    const copy = join(String(test.path), '..', 'damaged.db');

    await writeFile(copy, '', { mode: 0o600 });
    await test.store.backup(copy);

    const bytes = await readFile(copy);

    // The first page's b-tree header: a page type SQLite has no such thing as.
    bytes[100] = 0xff;
    await writeFile(copy, bytes);

    assert.throws(() => checkSqliteCopy(copy), /failed its check|malformed/);
  });
});

describe('where the files cannot be checked', () => {
  it('has nothing to check for :memory: or a PostgreSQL store', async () => {
    const memory = openStore({ driver: 'sqlite', path: ':memory:' });
    const postgres = openStore({
      driver: 'postgres',
      url: 'postgres://127.0.0.1:1/none',
    });

    try {
      const inMemory = await memory.inspectFiles();
      const server = await postgres.inspectFiles();

      assert.equal(inMemory, null);
      assert.equal(server, null);
    } finally {
      await memory.close();
      await postgres.close();
    }
  });

  it('cannot tell where /proc has nothing for it', async () => {
    const gone = await inspectSqliteFiles('/nonexistent/dir/vespiary.db');

    assert.equal(gone, null);
  });
});
