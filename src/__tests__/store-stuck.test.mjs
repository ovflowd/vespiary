import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { pathExists } from '#core/file-entry.mjs';
import { STUCK_CHECKS } from '#store/constants.mjs';
import { tempDaemonHome } from '#test/daemon-home.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { CHECK_MS, SLOW_MS } from './fixtures/stuck-preload.mjs';

const PRELOAD = pathToFileURL(
  join(import.meta.dirname, 'fixtures', 'stuck-preload.mjs')
).href;
const CHILD = join(import.meta.dirname, 'fixtures', 'stuck-store.mjs');

/** Long enough for any machine, and far from the 5 minutes of a real watch. */
const GONE_WITHIN_MS = 60_000;

/**
 * Runs a child to its end, or ends it when it stays.
 *
 * @param {string[]} args - Scenario, database and the words planted
 * @param {NodeJS.ProcessEnv} [env] - Its environment besides this one
 * @returns {Promise<{ code: unknown, out: string, err: string, ms: number }>}
 * Its exit status, what it wrote and how long it took
 */
const run = (args, env) =>
  new Promise(resolve => {
    const started = performance.now();

    execFile(
      process.execPath,
      ['--import', PRELOAD, CHILD, ...args],
      {
        env: { ...process.env, ...env },
        timeout: GONE_WITHIN_MS,
        killSignal: 'SIGKILL',
      },
      (error, out, err) =>
        resolve({
          code: error ? (error.signal ?? error.code) : 0,
          out,
          err,
          ms: performance.now() - started,
        })
    );
  });

it('gives a hanging thread far less here than a daemon does', () => {
  assert.ok(STUCK_CHECKS * CHECK_MS < SLOW_MS / 2);
});

describe('a process whose database thread hangs', () => {
  // The first can be ended from outside its thread, the second cannot: it is a
  // statement SQLite never finishes, as one on a disk that stopped answering.
  for (const words of ['planted hang', 'planted endless']) {
    for (const scenario of ['writer', 'reader', 'drain']) {
      it(`is gone with status 1 (${scenario}, ${words})`, async () => {
        await using dir = await tempDirectory('v-stuck-');

        const child = await run([scenario, join(dir.path, 'a.db'), words]);

        assert.equal(child.code, 1, child.err);
        assert.match(child.out, /^hanging\n/);
        assert.match(child.out, /a database thread did not answer for/);
        // Closing did not wait for the thread either.
        assert.equal(child.out.includes('closed'), scenario === 'drain');
      });
    }

    for (const scenario of ['daemon', 'daemon-sigterm']) {
      it(`stops the daemon with status 1 (${scenario}, ${words})`, async () => {
        await using home = await tempDaemonHome();
        const env = {
          VESPIARY_HOME: home.path,
          VESPIARY_LISTEN_PORT: '0',
          VESPIARY_SOCKET: home.socket,
        };

        const child = await run([scenario, '', words], env);

        assert.equal(child.code, 1, child.err);
        assert.match(child.out, /hanging/);
        assert.match(child.out + child.err, /a database thread/);
        // A stop under way when the thread is given up is not waited for.
        const left = await pathExists(join(home.path, 'run', 'vespiary.pid'));
        assert.equal(left && scenario === 'daemon', false);
      });
    }
  }
});

describe('a daemon told twice to stop', () => {
  // Long before the watch gives the thread up, which takes 5 minutes here.
  for (const words of ['planted hang', 'planted endless']) {
    it(`is gone at once with status 1 (${words})`, async () => {
      await using home = await tempDaemonHome();

      const child = await run(['daemon-twice', '', words], {
        VESPIARY_HOME: home.path,
        VESPIARY_LISTEN_PORT: '0',
        VESPIARY_SOCKET: home.socket,
        STUCK_REAL_WATCH: '1',
      });

      assert.equal(child.code, 1, child.err);
      assert.match(child.out, /hanging/);
    });
  }
});

describe('a process whose database thread is long at wanted work', () => {
  it('goes on through a migration, a rewrite, a backup and a long queue', async () => {
    await using dir = await tempDirectory('v-stuck-');
    const path = join(dir.path, 'a.db');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE t (v INTEGER); INSERT INTO t VALUES (0)');
    db.close();

    const child = await run(['busy', path]);

    assert.equal(child.code, 0, child.err);
    assert.equal(child.out, 'migrated\nrewritten\ncopied\nqueued\n');
  });
});
