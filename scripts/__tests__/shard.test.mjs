import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { tempDirectory } from '#test/temp.mjs';

import { share } from '../shard.mjs';

const script = join(import.meta.dirname, '../shard.mjs');

it('gives every file to one shard and spreads the largest', () => {
  const files = Array.from({ length: 11 }, (_, i) => ({
    path: `${i}.test.mjs`,
    size: i < 8 ? 100 - i : 1,
  }));
  const shards = [1, 2, 3, 4].map(index => share(files, `${index}/4`));

  assert.deepEqual(
    shards.flat().toSorted(),
    files.map(({ path }) => path).toSorted()
  );
  assert.deepEqual(
    shards.map(shard => shard.slice(0, 2)),
    [0, 1, 2, 3].map(i => [`${i}.test.mjs`, `${i + 4}.test.mjs`])
  );
  // The order in which the disk lists the files changes nothing.
  assert.deepEqual(share(files.toReversed(), '3/4'), shards[2]);
  for (const shard of ['', '0/4', '5/4', '1', 'a/b', '1.5/4']) {
    assert.throws(() => share(files, shard), /Not a shard/, shard);
  }
});

it('runs its share with the options given, and fails as the tests do', async () => {
  await using dir = await tempDirectory('shard-');
  await mkdir(join(dir.path, 'src'));
  for (const [name, body] of [
    ['large', `() => {} /* ${'x'.repeat(99)} */`],
    ['small', "() => { throw new Error('broken'); }"],
  ]) {
    await writeFile(
      join(dir.path, `src/${name}.test.mjs`),
      `import { it } from 'node:test';\nit('${name}', ${body});\n`
    );
  }
  /**
   * @param {string} shard - Which part of how many
   * @param {string} glob - Which files there are
   * @returns {{status: number | null, stdout: string}} How the run ended
   */
  const run = (shard, glob = 'src/**/*.test.mjs') => {
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    return spawnSync(
      process.execPath,
      [script, shard, '--test-reporter=tap', glob],
      { cwd: dir.path, env, encoding: 'utf8' }
    );
  };

  const first = run('1/2');
  assert.equal(first.status, 0);
  assert.match(first.stdout, /^ok 1 - large$/m);
  assert.doesNotMatch(first.stdout, /small/);
  const second = run('2/2');
  assert.equal(second.status, 1);
  assert.match(second.stdout, /^not ok 1 - small$/m);
  assert.doesNotMatch(second.stdout, /large/);
  // Never everything instead of nothing.
  const none = run('1/2', 'web/**/*.test.mjs');
  assert.equal(none.status, 1);
  assert.equal(none.stdout, '');
});
