import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { cli } from '#cli/__tests__/fixtures/cli.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { createJanitorModule } from '#janitor/schedule.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { runSqlitePeer } from '#test/sqlite-peer.mjs';

/*
 * SQLite's locks are POSIX locks: whatever in the daemon opens and closes a
 * descriptor on vespiary.db or its -shm drops them all, and other programs
 * then take the database for unused. This walks the daemon through each path
 * that touches the database files, in its own process, and checks the locks
 * after every one; the executor's isolated start, which once did it, is in
 * src/executor/__tests__/isolation.test.mjs.
 */

const HELD = { deleted: [], unlocked: [] };
const COUNT = "SELECT count(*) AS n FROM kv WHERE namespace = 'e2e'";

describe(
  "the daemon's hold on its SQLite store",
  { skip: process.platform !== 'linux' },
  () => {
    it('keeps the locks through start, a janitor pass, a backup and doctor, and outlives another program', async () => {
      await using d = await startTestDaemon({
        modules: [createJanitorModule({ intervalMs: 0 })],
      });
      await using temp = await mkdtempDisposable(join(tmpdir(), 'vsp-e2e-'));
      const database = join(d.home, 'vespiary.db');
      const noTools = join(temp.path, 'bin');

      await mkdir(noTools);

      /**
       * @param {string} step
       */
      const assertHeld = async step => {
        const files = await d.services.health.files();

        assert.deepEqual(files, HELD, step);
      };

      await assertHeld('after the start, the migrations and the seed');

      const status = await d.adminFetch('/api/v1/status');
      /** @type {any} */
      const body = await status.json();

      const { version, ...store } = body.store;

      assert.match(version, /^3\.\d+/);
      assert.deepEqual(store, {
        driver: 'sqlite',
        backupAt: null,
        files: HELD,
        searchIndex: true,
      });

      const janitor = await d.adminFetch('/api/v1/janitor/run', {
        method: 'POST',
        body: { apply: true, full: true },
      });

      assert.equal(janitor.status, 200);
      await assertHeld('after a janitor pass');

      const backup = await cli(['backup', join(temp.path, 'copy.db')], {
        env: { VESPIARY_HOME: d.home },
      });

      assert.equal(backup.code, 0, backup.stderr);
      await assertHeld('after a backup');

      const doctor = await cli(['doctor', '--json'], {
        env: { VESPIARY_HOME: d.home, HOME: temp.path, PATH: noTools },
      });
      /** @type {any[]} */
      const checks = doctor.json().checks;
      const files = checks.find(check => check.id === 'store-files');

      assert.equal(files?.status, 'ok', files?.detail);
      await assertHeld('after doctor');

      await d.services.kv.set('e2e', 'before', 1);

      const read = await runSqlitePeer(database, 'read', COUNT);
      const wal = await pathExists(`${database}-wal`);
      const shm = await pathExists(`${database}-shm`);

      assert.equal(read.rows?.[0]?.n, 1);
      assert.deepEqual([wal, shm], [true, true], 'its exit deletes neither');

      await d.services.kv.set('e2e', 'after', 2);

      const seen = await runSqlitePeer(database, 'read', COUNT);

      assert.equal(seen.rows?.[0]?.n, 2, 'later writes reach the database');
      await assertHeld('after another program came and went');
    });
  }
);
