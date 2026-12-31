/**
 * Kills `store undo` and `restore` before each step in turn, and runs them
 * again.
 */
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { copyToSqliteFile } from '#store/backup-copy.mjs';
import { ensureBackupKey } from '#store/backup-key.mjs';
import { sealTo } from '#store/backup-library.mjs';
import { openStore } from '#store/index.mjs';

import {
  configured,
  everyStep,
  jobCount,
  node,
  startsOn,
  useFilledStore,
} from './fixtures/killed.mjs';

useFilledStore();

/**
 * Each case runs the command once per step it can be killed at, which takes a
 * slow machine far longer than a test is given by default.
 */
const SLOW = { timeout: 10 * 60_000 };

// Each case runs processes of its own on files of its own: side by side.
describe('an undo or a restore that is killed', { concurrency: true }, () => {
  it('leaves an undo that can be run again', SLOW, async () => {
    const steps = await everyStep(async at => {
      await using n = await node();
      const to = join(n.home, 'other.db');
      const moved = await n.command(['store', 'move', to, '--yes']);
      const first = await n.command(['store', 'undo'], at);
      const now = await configured(n);
      const found = await startsOn(now);

      assert.equal(moved.code, 0, moved.stderr);
      assert.ok(
        found === 'refuses' || found === jobCount(),
        `step ${at}: ${found}`
      );

      if (first.killed) {
        const again = await n.command(['store', 'undo']);
        const nothing = /no move to undo/.test(again.stderr);
        assert.ok(again.code === 0 || nothing, `step ${at}: ${again.stderr}`);
      }

      const ended = await configured(n);
      const back = await startsOn(ended);
      assert.equal(ended.url, n.database, `step ${at}`);
      assert.equal(back, jobCount(), `step ${at}`);

      return first.killed;
    });

    assert.ok(steps > 3, `${steps} steps`);
  });

  it('leaves a restore with a database in place', SLOW, async () => {
    const steps = await everyStep(async at => {
      await using n = await node();
      const plain = join(n.home, 'saved.db');
      const file = join(n.home, 'saved.vbak');
      const store = openStore({ driver: 'sqlite', path: n.database });
      await copyToSqliteFile(store, plain);
      await store.run('DELETE FROM board');
      await store.close();
      const key = await ensureBackupKey(n.home, Date.now());
      await sealTo(plain, file, { key });

      const first = await n.command(['restore', file, '--yes'], at);
      // A daemon never finds nothing, which it would fill anew.
      const found = await startsOn({ driver: 'sqlite', url: n.database });
      assert.equal(found, jobCount(), `step ${at}`);

      if (first.killed) {
        const again = await n.command(['restore', file, '--yes']);
        assert.equal(again.code, 0, `step ${at}: ${again.stderr}`);
      }

      const names = await readdir(n.home);
      const left = await readdir(join(n.home, 'run'));
      const bytes = await readFile(n.database);
      assert.ok(bytes.length > 4096);
      assert.ok(!names.some(name => name.endsWith('.restoring')), `${names}`);
      assert.deepEqual(left, [], `step ${at}`);

      return first.killed;
    });

    assert.ok(steps > 3, `${steps} steps`);
  });
});
