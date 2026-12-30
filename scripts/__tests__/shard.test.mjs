import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { tempDirectory } from '#test/temp.mjs';

import { share } from '../shard.mjs';
import slowFiles from '../slow-files.mjs';

const root = join(import.meta.dirname, '../..');
const script = join(root, 'scripts/shard.mjs');

it('gives every file to one shard, and each shard as much to do', () => {
  const slow = { a: 60, b: 50, c: 30, d: 20, e: 20 };
  const files = [...'abcde', ...Array.from({ length: 40 }, (_, i) => `f${i}`)];
  const shards = [1, 2, 3].map(index => share(files, `${index}/3`, slow));
  assert.deepEqual(shards.flat().toSorted(), files.toSorted());
  const seconds = shards.map(shard =>
    shard.reduce(
      (sum, file) => sum + (slow[/** @type {'a'} */ (file)] ?? 1.3),
      0
    )
  );
  assert.ok(Math.max(...seconds) - Math.min(...seconds) < 2, `${seconds}`);
  assert.deepEqual(
    shards.map(([first]) => first),
    ['a', 'b', 'c']
  );
  // The order in which the disk lists the files changes nothing.
  assert.deepEqual(share(files.toReversed(), '3/3', slow), shards[2]);
  for (const shard of ['', '0/4', '5/4', '1', 'a/b', '1.5/4']) {
    assert.throws(() => share(files, shard, slow), /Not a shard/, shard);
  }
});

it('has a list of slow files that is not out of date', async () => {
  const text = await readFile(join(root, 'test/slow-files.json'), 'utf8');
  const listed = Object.entries(JSON.parse(text));
  for (const [file, seconds] of listed) {
    assert.ok(Number.isInteger(seconds) && seconds >= 10, file);
  }
  // One that was renamed only makes the shards a little less even.
  const gone = listed.filter(([file]) => !existsSync(join(root, file)));
  assert.ok(gone.length < listed.length / 5, `gone: ${gone.join(' ')}`);
});

/** @yields {object} The ends of a slow file, a quick one and the whole run */
async function* ends() {
  for (const [name, duration_ms] of [
    ['slow', 12_400],
    ['quick', 9_000],
  ]) {
    const file = join(process.cwd(), `src/${name}.test.mjs`);
    yield { type: 'test:summary', data: { file, duration_ms } };
  }
  yield { type: 'test:summary', data: { duration_ms: 60_000 } };
}

it('names the slow files of a run', async () => {
  const lines = [];
  for await (const line of slowFiles(/** @type {any} */ (ends()))) {
    lines.push(line);
  }
  assert.deepEqual(lines, ['Slow test file: "src/slow.test.mjs": 12\n']);
});

it('runs its share with the options given, and fails as the tests do', async () => {
  await using dir = await tempDirectory('shard-');
  await mkdir(join(dir.path, 'src'));
  for (const [name, body] of [
    ['a', '() => {}'],
    ['b', "() => { throw new Error('broken'); }"],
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
    return spawnSync(process.execPath, [script, shard, ...tap, glob], {
      cwd: dir.path,
      env,
      encoding: 'utf8',
    });
  };
  const tap = ['--test-reporter=tap', '--test-reporter-destination=stdout'];

  const first = run('1/2');
  assert.equal(first.status, 0);
  assert.match(first.stdout, /^ok 1 - a$/m);
  assert.doesNotMatch(first.stdout, / - b$/m);
  const second = run('2/2');
  assert.equal(second.status, 1);
  assert.match(second.stdout, /^not ok 1 - b$/m);
  assert.doesNotMatch(second.stdout, / - a$/m);
  // Never everything instead of nothing.
  const none = run('1/2', 'web/**/*.test.mjs');
  assert.equal(none.status, 1);
  assert.equal(none.stdout, '');
});
