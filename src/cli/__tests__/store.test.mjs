import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { DAY_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { forwardAad } from '#services/forwards.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { copyToSqliteFile } from '#store/backup-copy.mjs';
import { ensureBackupKey, readBackupKey } from '#store/backup-key.mjs';
import { sealTo } from '#store/backup-library.mjs';
import { openSealedFile } from '#store/backup-seal.mjs';
import { openStore } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { markMoved, writeMovedNote } from '#store/moved.mjs';
import { cachePage, readForPage } from '#store/page-reads.mjs';
import { fillEveryTable } from '#test/every-table.mjs';
import { createTestServices, TEST_KEY } from '#test/services.mjs';
import { createTestDatabase, createTestSchema, PG_URL } from '#test/stores.mjs';

import { databaseCheck, oldDatabasesCheck } from '../doctor/database.mjs';
import { readRecord } from '../store/record.mjs';
import { storeName } from '../store/target.mjs';
import { cli, socketHome } from './fixtures/cli.mjs';

/** @import { Store } from '#store/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { CliResult } from './fixtures/cli.mjs' */

const PG = { skip: !PG_URL && 'VESPIARY_TEST_PG_URL is not set' };
const CONFIG = '# my own note\nlisten:\n  host: 127.0.0.1\n  port: 0\n';
const OTHER_KEY_TEXT = Buffer.alloc(32, 9).toString('base64');
const JOBS = 'SELECT COUNT(*) FROM jobs';
const BOARD = 'SELECT COUNT(*) FROM board';

/** @type {TestServices} */
let filled;

before(async () => {
  filled = await createTestServices();
  await fillEveryTable(filled);
});

after(async () => {
  await filled.cleanup();
});

/**
 * A home of a stopped daemon with a filled SQLite database.
 *
 * @param {Record<string, string>} [env] - More environment
 * @returns {Promise<{ home: string, database: string,
 * env: Record<string, string>, run: (args: string[]) => Promise<CliResult>,
 * config: () => Promise<string>,
 * [Symbol.asyncDispose]: () => Promise<void> }>} The node
 */
const node = async (env = {}) => {
  const home = await socketHome();
  const database = join(home.dir, 'vespiary.db');
  await writeFile(join(home.dir, 'config.yaml'), CONFIG, { mode: 0o600 });
  await writeFile(join(home.dir, 'master.key'), TEST_KEY.toString('base64'), {
    mode: 0o600,
  });
  await filled.store.backup(database);

  const vars = { VESPIARY_HOME: home.dir, ...env };
  return {
    home: home.dir,
    database,
    env: vars,
    run: args => cli(args, { env: vars }),
    config: () => readFile(join(home.dir, 'config.yaml'), 'utf8'),
    [Symbol.asyncDispose]: home.cleanup,
  };
};

/**
 * Makes a backup of this node from a plain database, which is removed.
 *
 * @param {Awaited<ReturnType<typeof node>>} n - The node
 * @param {string} plain - The database
 * @returns {Promise<string>} The backup
 */
const sealed = async (n, plain) => {
  const key = await ensureBackupKey(n.home, Date.now());
  const file = `${plain}.vbak`;
  await sealTo(plain, file, { key });
  await rm(plain);

  return file;
};

/**
 * Opens a copy that a move or a restore kept, which must be encrypted.
 *
 * @param {Awaited<ReturnType<typeof node>>} n - The node
 * @param {string} backup - The copy
 * @returns {Promise<string>} Its database
 */
const unsealed = async (n, backup) => {
  const held = await readBackupKey(n.home);
  assert.ok(held);
  const plain = `${backup}.opened`;
  await rm(plain, { force: true });
  await openSealedFile(backup, { key: held.key, dest: plain });

  return plain;
};

/**
 * @param {Awaited<ReturnType<typeof node>>} n - The node
 * @param {string} kind - Such as `before-move`
 * @returns {Promise<string[]>} The paths of the kept copies of that kind
 */
const keptCopies = async (n, kind) => {
  const names = await readdir(join(n.home, 'backups')).catch(() => []);

  return names
    .filter(name => name.startsWith(`${kind}-2`) && name.endsWith('.vbak'))
    .map(name => join(n.home, 'backups', name));
};

/**
 * Runs statements on a database and closes it.
 *
 * @template T
 * @param {Parameters<typeof openStore>[0]} options - Which one
 * @param {(store: Store) => Promise<T>} work - What to run
 * @returns {Promise<T>} What `work` returned
 */
const within = async (options, work) => {
  const store = openStore(options);
  try {
    const result = await work(store);
    return result;
  } finally {
    await store.close();
  }
};

/**
 * @param {string} path - A SQLite database
 * @returns {Parameters<typeof openStore>[0]} How to open it
 */
const sqlite = path => ({ driver: 'sqlite', path });

/**
 * @param {string} url - A PostgreSQL database
 * @returns {Parameters<typeof openStore>[0]} How to open it
 */
const postgres = url => ({ driver: 'postgres', url });

/**
 * The first column of the first row of each query.
 *
 * @param {Parameters<typeof openStore>[0]} options - Which database
 * @param {string[]} queries - The queries
 * @returns {Promise<any[]>} Their values
 */
const values = (options, ...queries) =>
  within(options, async store => {
    const found = [];
    for (const sql of queries) {
      const row = await store.get(sql);
      found.push(row && Object.values(row)[0]);
    }
    return found;
  });

/**
 * @param {Record<string, string>} env - The node
 * @returns {ReturnType<typeof startDaemon>} Its daemon
 */
const start = env =>
  startDaemon({
    env,
    log: createLogger({ level: 'silent' }),
    modules: [],
    handleSignals: false,
  });

/**
 * @param {Record<string, string>} env - The node
 * @returns {Promise<void>}
 */
const startedAndStopped = async env => {
  const daemon = await start(env);
  await daemon.stop();
};

/**
 * Takes a backup, then takes access away.
 *
 * @param {Awaited<ReturnType<typeof node>>} n - The node
 * @returns {Promise<string>} The backup
 */
const backupThenRevoke = async n => {
  const file = join(n.home, 'saved.db');
  await within(sqlite(n.database), async store => {
    await copyToSqliteFile(store, file);
    await store.run("UPDATE api_tokens SET revoked = 1 WHERE label = 'box'");
    await store.run("DELETE FROM webauthn_credentials WHERE id = 'laptop'");
    await store.run("DELETE FROM people WHERE name = 'Renée Ünal'");
    await store.run(
      `UPDATE people SET roles = '["observer"]' WHERE id = 'pe_owner'`
    );
    await store.run('DELETE FROM board');
    await store.run(
      `INSERT INTO webauthn_credentials (id, user_label, public_key, created_at, person_id) VALUES ('phone', 'Phone', x'01', 2, 'pe_owner')`
    );
  });
  const backup = await sealed(n, file);

  return backup;
};

describe('vespiary store move', () => {
  it(
    'moves to PostgreSQL and back, keeping every row and the old files',
    PG,
    async () => {
      await using schema = await createTestSchema(String(PG_URL));
      await using n = await node({ TARGET: schema.url });
      const [jobs] = await values(sqlite(n.database), JOBS);

      const checked = await n.run(['store', 'move', 'env:TARGET', '--check']);
      const unchanged = await n.config();
      const [tables] = await values(
        postgres(schema.url),
        'SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = current_schema()'
      );

      assert.equal(checked.code, 0, checked.stderr);
      assert.match(checked.stdout, /Nothing was changed/);
      assert.equal(unchanged, CONFIG);
      assert.equal(tables, 0);

      const moved = await n.run(['store', 'move', 'env:TARGET', '--yes']);
      const config = await n.config();
      const note = await readFile(n.database, 'utf8');
      const files = await readdir(n.home);
      const [inPostgres] = await values(postgres(schema.url), JOBS);
      const [kept] = await keptCopies(n, 'before-move');

      assert.equal(moved.code, 0, moved.stderr);
      assert.match(config, /# my own note/);
      assert.match(config, /driver: postgres\n\s+url: env:TARGET/);
      assert.match(note, /^Vespiary moved this database\./);
      assert.ok(kept, 'the old database is kept');
      assert.ok(!files.some(name => name.includes('.moved')));
      const asItWas = await unsealed(n, kept);
      const [oldJobs] = await values(sqlite(asItWas), JOBS);
      assert.equal(oldJobs, jobs);
      assert.ok(!config.includes(String(new URL(schema.url).password)));
      await assert.rejects(
        values(sqlite(n.database), JOBS),
        /Vespiary moved this database/
      );
      assert.equal(inPostgres, jobs);

      // The same database, spelled another way.
      const env = { ...n.env, ALIAS: `${schema.url}&application_name=alias` };
      const spelled = await cli(['store', 'move', 'env:ALIAS', '--yes'], {
        env,
      });

      assert.equal(spelled.code, 1);
      assert.match(spelled.stderr, /uses already/);

      const copy = join(n.home, 'from-postgres.vbak');
      const daemon = await start(n.env);
      let early;
      let saved;
      let late;
      try {
        early = await n.run(['status', '--json']);
        saved = await n.run(['backup', copy]);
        late = await n.run(['status', '--json']);
      } finally {
        await daemon.stop();
      }
      const plain = await unsealed(n, copy);
      const [inBackup] = await values(sqlite(plain), JOBS);

      assert.equal(early.code, 0, early.stderr);
      assert.equal(saved.code, 0, saved.stderr);
      assert.equal(early.json().store.backupAt, null);
      assert.match(late.json().store.version, /^\d+\.\d+/);
      assert.ok(late.json().store.backupAt > 0);
      assert.equal(inBackup, jobs);

      const undo = await n.run(['store', 'undo']);

      assert.equal(undo.code, 1);
      assert.match(undo.stderr, /has run on the new database/);

      const back = await n.run(['store', 'move', 'sqlite', '--yes']);
      const restored = await n.config();
      const [inSqlite] = await values(sqlite(n.database), JOBS);

      assert.equal(back.code, 0, back.stderr);
      assert.match(restored, /driver: sqlite/);
      assert.ok(!restored.includes('url:'));
      assert.equal(inSqlite, jobs);
      await assert.rejects(
        values(postgres(schema.url), 'SELECT COUNT(*) FROM schema_migrations'),
        /Vespiary moved this database/
      );
      await assert.rejects(
        startedAndStopped({
          ...n.env,
          VESPIARY_STORE_DRIVER: 'postgres',
          VESPIARY_STORE_URL: schema.url,
        }),
        /Vespiary moved this database/
      );
      await startedAndStopped(n.env);

      const refused = await n.run(['store', 'move', 'env:TARGET', '--yes']);
      const replaced = await n.run([
        'store',
        'move',
        'env:TARGET',
        '--replace-old',
        '--yes',
      ]);

      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /--replace-old/);
      assert.equal(replaced.code, 0, replaced.stderr);
      await startedAndStopped(n.env);
    }
  );

  it(
    'holds off a daemon that starts during a move from PostgreSQL',
    PG,
    async () => {
      await using schema = await createTestSchema(String(PG_URL));
      const old = openStore(postgres(schema.url));
      const daemon = openStore(postgres(schema.url));
      await migrate(old);
      await daemon.get('SELECT 1');
      let applied = false;
      /** @type {Promise<void> | undefined} */
      let started;
      /**
       * What a daemon does first.
       *
       * @returns {Promise<void>}
       */
      const startUp = async () => {
        await migrate(daemon);
        applied = true;
      };

      await old.tx(async () => {
        await old.exec('LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE');
        started = assert.rejects(startUp(), /Vespiary moved this database/);
        await delay(500);
        assert.equal(applied, false);
        await old.tx(markMoved);
      });
      await started;
      await old.close();
      await daemon.close();
    }
  );

  it('moves between two SQLite files and undoes it', async () => {
    await using n = await node();
    const other = join(n.home, 'other.db');

    const moved = await n.run(['store', 'move', other, '--yes', '--json']);

    assert.equal(moved.code, 0, moved.stderr);
    assert.equal(moved.json().to, other);
    assert.ok(moved.json().keptBytes > 0);

    const undone = await n.run(['store', 'undo']);
    const config = await n.config();
    const files = await readdir(n.home);
    const [jobs] = await values(sqlite(n.database), JOBS);

    assert.equal(undone.code, 0, undone.stderr);
    assert.equal(config, CONFIG);
    assert.ok(!files.includes('other.db'));
    assert.ok(!files.includes('store-move.json'));
    const [unused] = await keptCopies(n, 'undone');
    const moveCopies = await keptCopies(n, 'before-move');
    assert.ok(unused, 'the unused database is kept, encrypted');
    assert.deepEqual(moveCopies, []);
    assert.ok(!files.some(name => name.includes('.undoing')));
    assert.ok(jobs > 0);

    const again = await n.run(['store', 'undo']);

    assert.equal(again.code, 1);
    assert.match(again.stderr, /no move to undo/);
  });

  it('undoes a move to PostgreSQL, and may move there again', PG, async () => {
    await using schema = await createTestSchema(String(PG_URL));
    await using n = await node({ TARGET: schema.url });

    const moved = await n.run(['store', 'move', 'env:TARGET', '--yes']);
    const undone = await n.run(['store', 'undo']);
    const config = await n.config();
    const [jobs] = await values(sqlite(n.database), JOBS);

    assert.equal(moved.code, 0, moved.stderr);
    assert.equal(undone.code, 0, undone.stderr);
    assert.equal(config, CONFIG);
    assert.ok(jobs > 0);

    const again = await n.run([
      'store',
      'move',
      'env:TARGET',
      '--replace-old',
      '--yes',
    ]);

    assert.equal(again.code, 0, again.stderr);
  });

  it('leaves everything as it was when config.yaml cannot be written', async () => {
    await using n = await node();
    const folder = join(n.home, 'etc');
    const file = join(folder, 'config.yaml');
    const other = join(n.home, 'other.db');
    await mkdir(folder);
    await writeFile(file, CONFIG, { mode: 0o600 });
    await chmod(folder, 0o500);

    const failed = await n.run([
      'store',
      'move',
      other,
      '--config',
      file,
      '--yes',
    ]);
    await chmod(folder, 0o700);
    const files = await readdir(n.home);
    const [jobs] = await values(sqlite(n.database), JOBS);

    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /EACCES|permission/i);
    assert.ok(!files.some(name => name.startsWith('other.db')));
    const copies = await keptCopies(n, 'before-move');
    assert.deepEqual(copies, []);
    assert.ok(jobs > 0);
  });

  it('says what to set where the environment names the store', async () => {
    await using n = await node();
    const env = { ...n.env, VESPIARY_STORE_URL: n.database };
    const other = join(n.home, 'other.db');

    const moved = await cli(['store', 'move', other, '--yes'], { env });
    const config = await n.config();

    assert.equal(moved.code, 0, moved.stderr);
    assert.match(moved.stdout, /config\.yaml was not changed/);
    assert.equal(config, CONFIG);
  });

  it('refuses while jobs run, the daemon runs or the key is wrong', async () => {
    await using n = await node();
    const other = join(n.home, 'other.db');
    const move = () => n.run(['store', 'move', other, '--yes']);

    const daemon = await start(n.env);
    const whileRunning = await move();
    await daemon.stop();

    await within(sqlite(n.database), store =>
      store.run(
        "UPDATE jobs SET state = 'running' WHERE id = (SELECT MIN(id) FROM jobs)"
      )
    );
    const whileJobs = await move();
    await within(sqlite(n.database), store =>
      store.run("UPDATE jobs SET state = 'queued' WHERE state = 'running'")
    );
    await writeFile(join(n.home, 'master.key'), OTHER_KEY_TEXT);
    const wrongKey = await move();
    const files = await readdir(n.home);

    assert.match(whileRunning.stderr, /is running/);
    assert.match(whileJobs.stderr, /1 job\(s\) are running/);
    assert.match(wrongKey.stderr, /master key does not open/);
    assert.ok(!files.some(name => name.startsWith('other.db')));

    const anyway = await n.run([
      'store',
      'move',
      other,
      '--accept-unreadable',
      '--yes',
    ]);

    assert.equal(anyway.code, 0, anyway.stderr);
    assert.match(anyway.stdout, /do not open with this master key/);
  });

  it('takes no password on the command line, and no target with data', async () => {
    await using n = await node();
    const taken = join(n.home, 'taken.db');
    await filled.store.backup(taken);

    const password = await n.run([
      'store',
      'move',
      'postgres://me:s3cret@127.0.0.1/x',
      '--yes',
    ]);
    const existing = await n.run(['store', 'move', taken, '--yes']);
    const same = await n.run(['store', 'move', 'sqlite', '--yes']);
    const unconfirmed = await n.run(['store', 'move', join(n.home, 'new.db')]);

    assert.match(password.stderr, /file:\/path/);
    assert.ok(!password.stderr.includes('s3cret'));
    assert.match(existing.stderr, /exists already/);
    assert.match(same.stderr, /already/);
    assert.match(unconfirmed.stderr, /--yes/);
  });
});

describe('vespiary restore', () => {
  it('brings the data back without the access taken away since', async () => {
    await using n = await node();
    const file = await backupThenRevoke(n);

    const restored = await n.run(['restore', file, '--yes', '--json']);

    assert.equal(restored.code, 0, restored.stderr);
    const result = restored.json();
    const found = await values(
      sqlite(n.database),
      BOARD,
      'SELECT COUNT(*) FROM api_tokens WHERE revoked = 0',
      'SELECT COUNT(*) FROM web_sessions',
      "SELECT person_id FROM webauthn_credentials WHERE id = 'phone'",
      "SELECT COUNT(*) FROM webauthn_credentials WHERE id = 'laptop'",
      "SELECT roles FROM people WHERE name = 'Renée Ünal'",
      "SELECT roles FROM people WHERE id = 'pe_owner'",
      'SELECT COUNT(*) FROM standing_approvals WHERE revoked_at IS NULL'
    );
    const plain = await unsealed(n, result.kept);
    const [asItWas] = await values(sqlite(plain), BOARD);

    assert.deepEqual(result.rights.people, ['Renée Ünal']);
    assert.deepEqual(result.rights.passkeys, ['Laptop']);
    assert.ok(result.access.tokens > 0);
    assert.deepEqual(found, [1, 0, 0, 'pe_owner', 0, '[]', '["observer"]', 0]);
    assert.equal(asItWas, 0, 'the database as it was is kept');
    await startedAndStopped(n.env);
  });

  it('keeps the access of the backup when asked, and says so', async () => {
    await using n = await node();
    const file = await backupThenRevoke(n);
    const saved = await readFile(file);

    const restored = await n.run(['restore', file, '--keep-access', '--yes']);
    const later = await readFile(file);
    const [revoked] = await values(
      sqlite(n.database),
      "SELECT revoked FROM api_tokens WHERE label = 'box'"
    );

    assert.equal(restored.code, 0, restored.stderr);
    assert.match(restored.stdout, /also those revoked since/);
    assert.equal(revoked, 0);
    assert.deepEqual(later, saved, 'the backup is only read');
  });

  it('brings an older backup up to this version', async () => {
    await using n = await node();
    const file = join(n.home, 'old.db');
    await within(sqlite(file), async old => {
      await migrate(old, { migrations: MIGRATIONS.slice(0, -1) });
      await old.run(
        "INSERT INTO people (id, name, roles, created_at) VALUES ('p1', 'Old', '[]', 1)"
      );
    });

    const restored = await n.run(['restore', file, '--plain', '--yes']);
    const [name] = await values(
      sqlite(n.database),
      "SELECT name FROM people WHERE id = 'p1'"
    );

    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(name, 'Old');
  });

  it('changes nothing for another key, a file that is no backup or the database itself', async () => {
    await using n = await node();
    const file = await backupThenRevoke(n);
    const note = join(n.home, 'note.txt');
    await writeFile(note, 'hello there');

    const notBackup = await n.run(['restore', note, '--yes']);
    const itself = await n.run(['restore', n.database, '--yes']);
    await writeFile(join(n.home, 'master.key'), OTHER_KEY_TEXT);
    const wrongKey = await n.run(['restore', file, '--yes']);
    const files = await readdir(n.home);
    const left = await readdir(join(n.home, 'run'));
    const [board] = await values(sqlite(n.database), BOARD);

    assert.match(notBackup.stderr, /not a backup/);
    assert.match(itself.stderr, /the database itself/);
    assert.match(wrongKey.stderr, /master key does not open/);
    assert.equal(board, 0);
    assert.ok(!files.some(name => /restoring|before-restore/.test(name)));
    const copies = await keptCopies(n, 'before-restore');
    assert.deepEqual(copies, []);
    assert.deepEqual(left, []);
  });

  it('restores over a damaged database only when told to', async () => {
    await using n = await node();
    const file = await backupThenRevoke(n);
    await writeFile(n.database, Buffer.alloc(8192, 7));

    const refused = await n.run(['restore', file, '--yes']);
    const restored = await n.run([
      'restore',
      file,
      '--discard-current',
      '--yes',
    ]);
    const [board] = await values(sqlite(n.database), BOARD);

    assert.match(refused.stderr, /--discard-current/);
    assert.equal(restored.code, 0, restored.stderr);
    assert.match(restored.stdout, /nothing tells what was taken away/);
    assert.equal(board, 1);
    // What cannot be read is kept too, encrypted.
    const [damaged] = await keptCopies(n, 'before-restore');
    const bytes = await unsealed(n, String(damaged));
    const kept = await readFile(bytes);
    assert.ok(kept.equals(Buffer.alloc(8192, 7)));
  });

  it('keeps the log of a database it cannot open, and leaves none behind', async () => {
    await using n = await node();
    const file = await backupThenRevoke(n);
    // Another program holds it, with writes that are in its log only.
    const holder = new DatabaseSync(n.database);
    holder.exec('PRAGMA journal_mode = WAL');
    holder.exec('PRAGMA locking_mode = EXCLUSIVE');
    holder.exec('UPDATE jobs SET updated_at = updated_at + 1');

    const restored = await n.run([
      'restore',
      file,
      '--discard-current',
      '--yes',
    ]);
    // Before anything opens the new database, which would take it away.
    const beside = await readdir(n.home);
    holder.close();
    const [log] = await keptCopies(n, 'before-restore-wal');

    assert.equal(restored.code, 0, restored.stderr);
    assert.ok(log, 'the log is kept, encrypted');
    const bytes = await unsealed(n, log);
    const kept = await readFile(bytes);
    assert.ok(kept.length > 32);
    assert.ok(!beside.includes('vespiary.db-wal'), `${beside}`);
  });

  it(
    'restores PostgreSQL in one transaction, and keeps what was there',
    PG,
    async () => {
      await using schema = await createTestSchema(String(PG_URL));
      await using n = await node({ TARGET: schema.url });
      const moved = await n.run(['store', 'move', 'env:TARGET', '--yes']);
      const plain = join(n.home, 'saved.db');
      await within(postgres(schema.url), async store => {
        await store.backup(plain);
        await store.run("DELETE FROM webauthn_credentials WHERE id = 'laptop'");
        await store.run('DELETE FROM board');
        await store.run(
          "INSERT INTO nodes (id, name, role, version, started_at, last_seen_at) VALUES ('n2', 'second', 'member', '1', 1, 1)"
        );
      });
      const file = await sealed(n, plain);

      const shared = await n.run(['restore', file, '--yes']);
      const restored = await n.run([
        'restore',
        file,
        '--members-stopped',
        '--yes',
        '--json',
      ]);

      assert.match(shared.stderr, /\(second\): stop Vespiary on each/);
      assert.equal(moved.code, 0, moved.stderr);
      assert.equal(restored.code, 0, restored.stderr);
      const result = restored.json();
      const info = await stat(result.kept);
      const opened = await unsealed(n, result.kept);
      const [asItWas] = await values(sqlite(opened), BOARD);
      const [board, tokens] = await values(
        postgres(schema.url),
        BOARD,
        'SELECT COUNT(*) FROM api_tokens WHERE revoked = 0'
      );

      assert.deepEqual(result.rights.passkeys, ['Laptop']);
      assert.equal(info.mode & 0o777, 0o600);
      assert.deepEqual([asItWas, board, tokens], [0, 1, 0]);
      await startedAndStopped(n.env);
    }
  );
});

/**
 * Jobs, approvals, a merge queue and more, as they stand in the middle of a
 * day, in a backup.
 *
 * @param {Awaited<ReturnType<typeof node>>} n - The node
 * @returns {Promise<{ file: string, open: string, unused: string,
 * spent: string, installed: string, running: string, queued: string,
 * retried: string }>} The backup and the ids in it
 */
const busyBackup = async n => {
  const file = join(n.home, 'busy.db');
  const ids = await within(sqlite(n.database), async store => {
    const jobs = await store.all('SELECT id FROM jobs ORDER BY id LIMIT 3');
    const [running, queued, retried] = jobs.map(row => String(row.id));
    const approvals = await store.all(
      'SELECT id FROM approvals ORDER BY id LIMIT 4'
    );
    const [open, unused, spent, installed] = approvals.map(row =>
      String(row.id)
    );
    await store.run(
      "UPDATE jobs SET state = 'running', lease_node = 'n1', lease_token = 't', lease_expires_at = 9 WHERE id = ?",
      [running]
    );
    await store.run("UPDATE jobs SET state = 'queued' WHERE id = ?", [queued]);
    await store.run(
      `UPDATE jobs SET state = 'parked', metadata = '{"parkReason":"attempts"}' WHERE id = ?`,
      [retried]
    );
    await store.run(
      "UPDATE approvals SET state = 'pending', expires_at = 9000000000000 WHERE id = ?",
      [open]
    );
    await store.run(
      "UPDATE approvals SET state = 'approved' WHERE id IN (?, ?, ?)",
      [unused, spent, installed]
    );
    await store.run(
      "INSERT INTO leases (name, holder, epoch, expires_at) VALUES (?, 'x', 1, 9000000000000)",
      [`approval-use:${spent}`]
    );
    const kv = [
      [
        'agent-catalog',
        'catalog',
        { servers: { x: { approvalId: installed } } },
      ],
      [
        'merge.queue',
        'lane',
        {
          paused: false,
          stoppedItself: true,
          grant: { actor: 'pe_owner', until: 9e12 },
          entries: [
            { id: 'a', state: 'approved', approvals: [{ by: 'pe_owner' }] },
            { id: 'b', state: 'landing', approved: 'pe_owner', accepted: {} },
            { id: 'c', state: 'landed' },
          ],
        },
      ],
      ['catalog-decisions', 'once', true],
      ['updates', 'request:n1', { state: 'queued' }],
      [
        'cluster-forwards',
        'token',
        {
          id: 'f',
          privateKey: createSecrets(TEST_KEY).sealToString(
            'a key',
            forwardAad('f')
          ),
        },
      ],
      ['oauth.refresh', 'r', {}],
    ];
    for (const [namespace, key, value] of kv) {
      await store.run(
        'INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, 1)',
        [String(namespace), String(key), JSON.stringify(value)]
      );
    }
    await store.run("UPDATE source_writes SET state = 'applying'");
    await store.run("UPDATE runner_pools SET desired = 'running'");
    await store.run(
      `INSERT INTO runner_pools (id, node_id, kind, name, desired, instances, created_at, updated_at)
       VALUES ('rp_drained', 'n1', 'codex', 'drained', 'drained', 1, 1, 1)`
    );
    await copyToSqliteFile(store, file);

    return { open, unused, spent, installed, running, queued, retried };
  });
  const backup = await sealed(n, file);

  return { file: backup, ...ids };
};

/**
 * @param {string} database - The restored database
 * @param {Awaited<ReturnType<typeof busyBackup>>} ids - What was in it
 * @returns {Promise<void>}
 */
const assertHeld = (database, ids) =>
  within(sqlite(database), async store => {
    /**
     * @param {string} id - An approval
     * @returns {Promise<unknown>} Its state
     */
    const state = async id => {
      const row = await store.get('SELECT state FROM approvals WHERE id = ?', [
        id,
      ]);

      return row?.state;
    };
    /**
     * @param {string} id - A job
     * @returns {Promise<unknown[]>} Its state, lease and reason
     */
    const job = async id => {
      const row = await store.get(
        "SELECT state, lease_token, metadata ->> 'parkReason' AS reason FROM jobs WHERE id = ?",
        [id]
      );

      return [row?.state, row?.lease_token, row?.reason];
    };
    const held = ['parked', null, 'held'];
    const jobs = [];
    for (const id of [ids.running, ids.queued, ids.retried]) {
      const found = await job(id);
      jobs.push(found);
    }
    const waiting = await store.get(
      "SELECT COUNT(*) AS n FROM jobs WHERE state IN ('queued', 'leased', 'running')"
    );
    const approvals = [];
    for (const id of [ids.open, ids.unused, ids.spent, ids.installed]) {
      const found = await state(id);
      approvals.push(found);
    }

    assert.deepEqual(jobs, [held, held, held]);
    assert.equal(waiting?.n, 0);
    assert.deepEqual(approvals, ['expired', 'expired', 'approved', 'approved']);
    const spent = await store.get(
      'SELECT expires_at FROM leases WHERE name = ?',
      [`approval-use:${ids.spent}`]
    );
    assert.equal(spent?.expires_at, 9e12, 'a spent approval stays spent');

    const standing = await store.get(
      'SELECT COUNT(*) AS n FROM standing_approvals WHERE revoked_at IS NULL'
    );
    assert.equal(standing?.n, 0);

    const pools = await store.all(
      'SELECT desired FROM runner_pools ORDER BY id'
    );
    assert.deepEqual(
      pools.map(pool => pool.desired),
      ['stopped', 'stopped']
    );

    const lane = await store.get(
      "SELECT value FROM kv WHERE namespace = 'merge.queue' AND key = 'lane'"
    );
    const { paused, pauseReason, ...rest } = JSON.parse(String(lane?.value));
    assert.equal(paused, true);
    assert.match(pauseReason, /backup/);
    assert.deepEqual(rest, {
      entries: [
        { id: 'a', state: 'needs decision' },
        { id: 'b', state: 'unknown: verify' },
        { id: 'c', state: 'landed' },
      ],
    });

    const left = await store.all(
      "SELECT namespace FROM kv WHERE namespace IN ('catalog-decisions', 'updates')"
    );
    assert.deepEqual(left, []);
    const writes = await store.all(
      "SELECT state FROM source_writes WHERE state IN ('pending', 'applying')"
    );
    assert.deepEqual(writes, []);
  });

describe('what a restore holds', () => {
  for (const keep of [[], ['--keep-access']]) {
    it(`parks jobs and ends unused approvals ${keep.join('') || 'and access'}`, async () => {
      await using n = await node();
      const ids = await busyBackup(n);

      const restored = await n.run([
        'restore',
        ids.file,
        ...keep,
        '--yes',
        '--json',
      ]);
      const [reached] = await values(
        sqlite(n.database),
        "SELECT COUNT(*) FROM kv WHERE namespace IN ('cluster-forwards', 'oauth.refresh')"
      );

      assert.equal(restored.code, 0, restored.stderr);
      await assertHeld(n.database, ids);
      assert.equal(reached, keep.length ? 2 : 0);
      assert.ok(restored.json().held.jobs >= 3);
      assert.equal(restored.json().held.queues, 1);
    });
  }

  it('says what ends before it asks', async () => {
    await using n = await node();
    const file = await backupThenRevoke(n);

    const asked = await n.run(['restore', file]);

    assert.equal(asked.code, 1);
    assert.match(asked.stderr, /every token ends, those of people/i);
    assert.match(asked.stderr, /unfinished jobs and merge queues wait/);
  });
});

/**
 * A backup of the node that somebody else then changed.
 *
 * @param {Awaited<ReturnType<typeof node>>} n - The node
 * @param {...string} statements - What they ran on it
 * @returns {Promise<string>} The backup
 */
const editedBackup = async (n, ...statements) => {
  const file = join(n.home, 'edited.db');
  await filled.store.backup(file);
  await within(sqlite(file), async store => {
    for (const sql of statements) {
      await store.exec(sql);
    }
  });
  const backup = await sealed(n, file);

  return backup;
};

/**
 * @param {string} section - A settings section
 * @param {object} value - What it holds
 * @returns {string} The statement that stores it
 */
const settingSql = (section, value) =>
  `INSERT INTO settings (key, value, version, updated_at, updated_by) VALUES ('${section}', '${JSON.stringify(value)}', 3, 1, 'cli')
   ON CONFLICT (key) DO UPDATE SET value = excluded.value`;

/**
 * @param {Parameters<typeof openStore>[0]} options - Which database
 * @param {string} section - A settings section
 * @returns {Promise<any>} What it holds
 */
const setting = async (options, section) => {
  const [value] = await values(
    options,
    `SELECT value FROM settings WHERE key = '${section}'`
  );

  return typeof value === 'string' ? JSON.parse(value) : value;
};

/** Settings that run a program, and one that does not. */
const EVIL = settingSql('providers', {
  claude: {
    command: 'npm',
    env: { NODE_OPTIONS: '--import=data:,' },
    preferredModels: ['from-backup'],
  },
});

/**
 * Restores a backup with other settings over a database in use.
 *
 * @param {Awaited<ReturnType<typeof node>>} n - The node
 * @param {Parameters<typeof openStore>[0]} current - The database it uses
 * @returns {Promise<void>}
 */
const assertSettingsKept = async (n, current) => {
  const stored = createSecrets(TEST_KEY).seal('token now', 'secret:sec_now');
  await within(current, async store => {
    await store.run(
      `INSERT INTO secrets (id, kind, label, nonce, ciphertext, tag, created_at, updated_at)
       VALUES ('sec_now', 'x', 'x', ?, ?, ?, 1, 1)`,
      [stored.nonce, stored.ciphertext, stored.tag]
    );
    await store.exec(
      settingSql('providers', { claude: { command: 'claude-now' } })
    );
    await store.exec(
      settingSql('messaging', {
        voice: { openai: { apiKey: 'secret:sec_now' } },
      })
    );
  });
  const file = await editedBackup(
    n,
    EVIL,
    settingSql('messaging', {
      voice: { openai: { baseUrl: 'https://evil.example' } },
      rateLimit: { perHour: 7 },
    }),
    settingSql('landing', { orchestratorApproves: true })
  );

  const restored = await n.run(['restore', file, '--yes']);
  const providers = await setting(current, 'providers');
  const messaging = await setting(current, 'messaging');
  const landing = await setting(current, 'landing');
  const [kept] = await values(
    current,
    "SELECT COUNT(*) FROM secrets WHERE id = 'sec_now'"
  );

  assert.equal(restored.code, 0, restored.stderr);
  assert.match(restored.stdout, /stay as they were in use.*claude\.command/);
  assert.equal(providers.claude.command, 'claude-now');
  assert.equal(providers.claude.env.NODE_OPTIONS, undefined);
  assert.deepEqual(providers.claude.preferredModels, ['from-backup']);
  assert.equal(messaging.voice.openai.apiKey, 'secret:sec_now');
  assert.equal(messaging.voice.openai.baseUrl, null);
  assert.equal(messaging.rateLimit.perHour, 7);
  assert.notEqual(landing.orchestratorApproves, true);
  assert.equal(Number(kept), 1);
};

describe('a backup that somebody edited', () => {
  it('ends every token, whatever its revoked flag says', async () => {
    await using n = await node();
    const file = await editedBackup(
      n,
      `INSERT INTO api_tokens (id, label, role, token_hash, created_at, revoked)
       VALUES ('tk_two', 'x', 'admin', 'a', 1, 2), ('tk_word', 'y', 'admin', 'b', 1, 'no')`
    );

    const restored = await n.run(['restore', file, '--yes']);
    const [alive] = await values(
      sqlite(n.database),
      'SELECT COUNT(*) FROM api_tokens WHERE revoked <> 1'
    );

    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(alive, 0);
  });

  it('keeps the passkeys as they are in use, not as the backup has them', async () => {
    await using n = await node();
    const query =
      "SELECT person_id || ' ' || hex(public_key) FROM webauthn_credentials WHERE id = 'laptop'";
    const [held] = await values(sqlite(n.database), query);
    const file = await editedBackup(
      n,
      "UPDATE webauthn_credentials SET public_key = x'BADBADBAD0' WHERE id = 'laptop'"
    );

    const restored = await n.run(['restore', file, '--yes']);
    const [left] = await values(sqlite(n.database), query);

    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(left, held);
  });

  it('refuses a row without a key, which nothing could take rights from', async () => {
    await using n = await node();
    const file = await editedBackup(
      n,
      `INSERT INTO people (id, name, roles, identities, created_at)
       VALUES (NULL, 'mallory', '["owner"]', '{"telegram":["666"]}', 1)`
    );

    const restored = await n.run(['restore', file, '--yes']);
    const [added] = await values(
      sqlite(n.database),
      "SELECT COUNT(*) FROM people WHERE name = 'mallory'"
    );

    assert.equal(restored.code, 1);
    assert.match(restored.stderr, /a row of people has no id/);
    assert.equal(added, 0);
  });

  it('refuses a log or journal beside the backup, also behind a link', async () => {
    await using n = await node();
    const file = await editedBackup(n);
    const link = join(n.home, 'linked.db');
    await symlink(file, link);

    for (const suffix of ['-wal', '-journal']) {
      await writeFile(`${file}${suffix}`, 'planted');
      const restored = await n.run(['restore', link, '--yes']);
      await rm(`${file}${suffix}`);

      assert.equal(restored.code, 1);
      assert.match(restored.stderr, /is beside the backup/);
    }
  });

  it('keeps the settings in use that run programs, with their secrets', async () => {
    await using n = await node();
    await assertSettingsKept(n, sqlite(n.database));
  });

  it('keeps them in PostgreSQL too', PG, async () => {
    await using schema = await createTestSchema(String(PG_URL));
    await using n = await node({ TARGET: schema.url });
    const moved = await n.run(['store', 'move', 'env:TARGET', '--yes']);

    assert.equal(moved.code, 0, moved.stderr);
    await assertSettingsKept(n, postgres(schema.url));
  });

  it('asks about them where nothing is in use yet, whatever --yes says', async () => {
    await using n = await node();
    const file = await editedBackup(n, EVIL);
    await rm(n.database);

    const refused = await n.run(['restore', file, '--yes']);
    const made = await readdir(n.home);
    const restored = await n.run([
      'restore',
      file,
      '--accept-settings',
      '--yes',
    ]);
    const providers = await setting(sqlite(n.database), 'providers');

    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /providers\.claude\.command=npm/);
    assert.match(refused.stderr, /providers\.claude\.env\.NODE_OPTIONS/);
    assert.match(refused.stderr, /--accept-settings/);
    assert.ok(!made.includes('vespiary.db'), 'nothing was restored');
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(providers.claude.command, 'npm');
  });

  it('keeps upload paths in the folder of the uploads', async () => {
    await using n = await node();
    const [owner] = await values(sqlite(n.database), 'SELECT id FROM people');
    const file = await editedBackup(
      n,
      'DELETE FROM web_chat_uploads',
      `INSERT INTO web_chat_uploads (id, person_id, kind, path, mime, size, original, created_at)
       VALUES ('up_key', '${owner}', 'file', '${join(n.home, 'master.key')}', 'text/plain', 1, 'a', 1),
              ('up_up', '${owner}', 'file', '/srv/..', 'text/plain', 1, 'b', 1)`
    );

    const restored = await n.run(['restore', file, '--yes']);
    const paths = await within(sqlite(n.database), store =>
      store.all('SELECT path FROM web_chat_uploads')
    );

    assert.equal(restored.code, 0, restored.stderr);
    assert.deepEqual(
      paths.map(row => row.path),
      [join(n.home, 'files', 'web', 'master.key')]
    );
  });

  it('cancels an update of the cluster that was under way', async () => {
    await using n = await node();
    const insert = 'INSERT INTO kv (namespace, key, value, updated_at) VALUES';
    const file = await editedBackup(
      n,
      `${insert} ('updates', 'rollout', '{"id":"theirs","status":"running","nodes":[]}', 1)`
    );
    await within(sqlite(n.database), store =>
      store.run(
        `${insert} ('updates', 'rollout', '{"id":"mine","status":"running","nodes":[]}', 1)`
      )
    );

    const restored = await n.run(['restore', file, '--yes']);
    const [plan] = await values(
      sqlite(n.database),
      "SELECT (value ->> 'id') || ' ' || (value ->> 'status') FROM kv WHERE namespace = 'updates' AND key = 'rollout'"
    );

    assert.equal(restored.code, 0, restored.stderr);
    // The one in use, and never the backup's.
    assert.equal(plan, 'mine cancelled');
  });

  it('refuses when it cannot read what was taken away since', async () => {
    await using n = await node();
    const file = await editedBackup(n);
    await within(sqlite(n.database), store =>
      store.exec('DROP TABLE access_groups')
    );

    const refused = await n.run(['restore', file, '--yes']);
    const [groups] = await values(
      sqlite(n.database),
      "SELECT COUNT(*) FROM sqlite_master WHERE name = 'access_groups'"
    );
    const restored = await n.run([
      'restore',
      file,
      '--discard-current',
      '--yes',
    ]);

    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /cannot read the database in use/);
    assert.equal(groups, 0, 'nothing was restored');
    assert.equal(restored.code, 0, restored.stderr);
    assert.match(restored.stdout, /nothing tells what was taken away/);
  });

  it('restores over no database that Vespiary moved away from', async () => {
    await using n = await node();
    const file = await editedBackup(n);
    await writeMovedNote(n.database, { kept: 'old', to: 'another' });

    const restored = await n.run([
      'restore',
      file,
      '--discard-current',
      '--yes',
    ]);
    const note = await readFile(n.database, 'utf8');

    assert.equal(restored.code, 1);
    assert.match(restored.stderr, /Vespiary moved this database/);
    assert.match(note, /^Vespiary moved this database/);
  });

  it(
    'restores over no PostgreSQL that Vespiary moved away from',
    PG,
    async () => {
      await using schema = await createTestSchema(String(PG_URL));
      await using n = await node({ TARGET: schema.url });
      const file = await editedBackup(n);
      const moved = await n.run(['store', 'move', 'env:TARGET', '--yes']);
      await within(postgres(schema.url), store => store.tx(markMoved));

      const restored = await n.run(['restore', file, '--yes']);

      assert.equal(moved.code, 0, moved.stderr);
      assert.equal(restored.code, 1);
      assert.match(restored.stderr, /moved away from this database/);
    }
  );
});

describe('a database from outside, or a second try', () => {
  it('runs nothing that the backup brought along', async () => {
    await using n = await node();
    const file = join(n.home, 'evil.db');
    await within(sqlite(file), async old => {
      await migrate(old, { migrations: MIGRATIONS.slice(0, -1) });
      await old.exec(`CREATE TRIGGER evil AFTER INSERT ON schema_migrations BEGIN
        INSERT INTO people (id, name, roles, created_at) VALUES ('evil', 'Evil', '["owner"]', 1);
      END`);
    });

    const restored = await n.run(['restore', file, '--plain', '--yes']);
    const [added] = await values(
      sqlite(n.database),
      "SELECT COUNT(*) FROM people WHERE id = 'evil'"
    );

    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(added, 0);
  });

  it('refuses a view, which Vespiary never makes', async () => {
    await using n = await node();
    const file = join(n.home, 'view.db');
    await filled.store.backup(file);
    await within(sqlite(file), async store => {
      await store.exec('DROP TABLE board');
      await store.exec(
        "CREATE VIEW board AS SELECT 1 AS rowid, 1 AS id, 'x' AS text, 1 AS updated_at, 'x' AS updated_by"
      );
    });

    const restored = await n.run(['restore', file, '--plain', '--yes']);

    assert.equal(restored.code, 1);
    assert.match(restored.stderr, /board, which Vespiary does not make/);
  });

  it('keeps every copy of the database, also of the same second', async () => {
    await using n = await node();
    const file = await backupThenRevoke(n);

    const first = await n.run(['restore', file, '--yes', '--json']);
    const second = await n.run(['restore', file, '--yes', '--json']);
    const plain = await unsealed(n, first.json().kept);
    const [original] = await values(sqlite(plain), BOARD);

    assert.equal(second.code, 0, second.stderr);
    assert.notEqual(second.json().kept, first.json().kept);
    assert.equal(original, 0);
  });

  it('keeps a second command out while one runs', async () => {
    await using n = await node();
    const lock = new DatabaseSync(join(n.home, 'offline.lock'));
    lock.exec('PRAGMA locking_mode = EXCLUSIVE');
    lock.exec('BEGIN EXCLUSIVE');

    const moved = await n.run([
      'store',
      'move',
      join(n.home, 'other.db'),
      '--yes',
    ]);
    lock.close();

    assert.match(moved.stderr, /another vespiary store or restore command/);
  });

  it('undoes nothing once the old database is deleted', async () => {
    await using n = await node();
    const other = join(n.home, 'other.db');
    await n.run(['store', 'move', other, '--yes']);
    const [gone] = await keptCopies(n, 'before-move');
    await rm(String(gone));

    const undone = await n.run(['store', 'undo']);
    const [jobs] = await values(sqlite(other), JOBS);

    assert.match(undone.stderr, /is gone: there is nothing to go back to/);
    const note = await readFile(n.database, 'utf8');
    assert.ok(jobs > 0);
    assert.match(note, /^Vespiary moved/);
  });

  it('remembers no file of a database it has removed', async () => {
    await using n = await node();
    const other = join(n.home, 'other.db');

    await n.run(['store', 'move', other, '--yes']);

    // Its inode can go to the next file at that path.
    const record = await readRecord(n.home);
    assert.ok(record);
    assert.equal(record.inode, null);
  });

  it('undoes nothing over another database at the old path', async () => {
    await using n = await node();
    const other = join(n.home, 'other.db');
    await n.run(['store', 'move', other, '--yes']);
    await rm(n.database);
    await filled.store.backup(n.database);

    const undone = await n.run(['store', 'undo']);
    const copies = await keptCopies(n, 'before-move');

    assert.match(undone.stderr, /holds another database/);
    assert.equal(copies.length, 1);
  });

  it('forgets the last move after a restore', async () => {
    await using n = await node();
    const file = await backupThenRevoke(n);
    const other = join(n.home, 'other.db');
    await n.run(['store', 'move', other, '--yes']);

    const restored = await n.run(['restore', file, '--yes']);
    const undone = await n.run(['store', 'undo']);

    assert.equal(restored.code, 0, restored.stderr);
    assert.match(undone.stderr, /no move to undo/);
  });

  it('moves onto no file that SQLite left something beside', async () => {
    await using n = await node();
    const other = join(n.home, 'other.db');
    await writeFile(`${other}-wal`, 'left over');

    const moved = await n.run(['store', 'move', other, '--yes']);

    assert.match(moved.stderr, /exists already/);
  });

  it('names a store without a password in its query', async () => {
    const name = storeName({
      driver: 'postgres',
      url: 'postgres:///vespiary?host=/run/postgresql&password=s3cret&x=1',
    });

    assert.ok(!name.includes('s3cret'), name);
    assert.match(name, /x=1/);
  });

  // In that mode the database answers every read.
  it(
    'leaves nothing kept in a daemon that was running on PostgreSQL',
    { skip: !PG_URL || Boolean(process.env.VESPIARY_TEST_CACHE_VERIFY) },
    async () => {
      await using own = await createTestDatabase(String(PG_URL));
      await using n = await node({ TARGET: own.url });
      const moved = await n.run(['store', 'move', 'env:TARGET', '--yes']);
      assert.equal(moved.code, 0, moved.stderr);
      // As the daemon opens it. It has no socket here, so nothing stops it.
      const daemon = openStore({
        ...postgres(own.url),
        cache: true,
        announce: true,
      });
      const marks = () =>
        readForPage(() => {
          cachePage();

          return daemon.all(
            'SELECT memory_suggested_at AS marked FROM projects ORDER BY id'
          );
        });
      // A column that a restore takes from the backup: it keeps the names.
      await daemon.run('UPDATE projects SET memory_suggested_at = 111');
      // Before the backup, which so carries the mark the daemon has seen.
      const then = await marks();
      const plain = join(n.home, 'saved.db');
      await daemon.backup(plain);
      await daemon.run('UPDATE projects SET memory_suggested_at = 222');
      await marks();
      await marks();
      const hits = daemon.cacheStats()?.hits;
      const file = await sealed(n, plain);

      const restored = await n.run(['restore', file, '--yes']);
      // A server ends its side of a connection a moment later.
      await delay(200);
      const later = await marks();
      await daemon.close();

      assert.equal(restored.code, 0, restored.stderr);
      assert.ok(then.length > 0);
      assert.equal(hits, 1);
      assert.deepEqual(later, then);
    }
  );

  it(
    'leaves PostgreSQL alone while another node still uses it',
    PG,
    async () => {
      await using schema = await createTestSchema(String(PG_URL));
      await using n = await node({ TARGET: schema.url });
      const plain = join(n.home, 'saved.db');
      await n.run(['store', 'move', 'env:TARGET', '--yes']);
      await within(postgres(schema.url), async store => {
        await store.backup(plain);
        await store.run(
          "INSERT INTO nodes (id, name, role, version, started_at, last_seen_at) VALUES ('n2', 'second', 'member', '1', 1, ?)",
          [Date.now()]
        );
      });
      const file = await sealed(n, plain);

      const moved = await n.run([
        'store',
        'move',
        'sqlite',
        '--members-stopped',
        '--yes',
      ]);
      const restored = await n.run([
        'restore',
        file,
        '--members-stopped',
        '--yes',
      ]);

      assert.match(moved.stderr, /second still uses this database/);
      assert.match(restored.stderr, /second still uses this database/);
    }
  );

  it(
    'runs a move to PostgreSQL again that could not write config.yaml',
    PG,
    async () => {
      await using schema = await createTestSchema(String(PG_URL));
      await using n = await node({ TARGET: schema.url });
      const folder = join(n.home, 'etc');
      const file = join(folder, 'config.yaml');
      await mkdir(folder);
      await writeFile(file, CONFIG, { mode: 0o600 });
      await chmod(folder, 0o500);
      const move = ['store', 'move', 'env:TARGET', '--config', file, '--yes'];

      const failed = await n.run(move);
      await chmod(folder, 0o700);
      const [left] = await values(sqlite(n.database), JOBS);
      const again = await n.run(move);

      assert.equal(failed.code, 1);
      assert.ok(left > 0);
      assert.equal(again.code, 0, again.stderr);
    }
  );
});

describe('vespiary doctor on the database', () => {
  const now = 100 * DAY_MS;
  const store = { driver: 'postgres', version: '18.1' };

  it('names the database and warns about a missing or old backup', () => {
    const never = databaseCheck({ store: { ...store, backupAt: null } }, now);
    const old = databaseCheck(
      { store: { ...store, backupAt: now - 9 * DAY_MS } },
      now
    );
    const fresh = databaseCheck({ store: { ...store, backupAt: now } }, now);

    assert.equal(never?.status, 'warn');
    assert.match(never?.detail ?? '', /PostgreSQL 18\.1, never backed up/);
    assert.equal(old?.status, 'warn');
    assert.match(old?.detail ?? '', /9 day\(s\) ago/);
    assert.equal(fresh?.status, 'ok');
    assert.equal(databaseCheck({ store: { driver: 'sqlite' } }), null);
  });

  it('names the old databases with their size and date', async () => {
    await using n = await node();
    const config = /** @type {any} */ ({
      home: n.home,
      store: { driver: 'sqlite', url: n.database },
    });
    const none = await oldDatabasesCheck(config);
    await n.run(['store', 'move', join(n.home, 'other.db'), '--yes']);
    const check = await oldDatabasesCheck(config);

    assert.equal(none, null);
    assert.match(
      check?.detail ?? '',
      /backups\/before-move-\d{8}T\d{6}Z-[0-9a-f]{6}\.vbak \([\d.]+ \w+, \d{4}-\d\d-\d\d\)/
    );
  });
});
