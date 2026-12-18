import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { wipeLeftoverRunFiles } from '../credentials.mjs';

describe('file remote run files', () => {
  it('removes what a crashed run left, never what a run under way holds', async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'creds-'));
    const run = join(home.path, 'sources', 'run');
    const pulls = join(home.path, 'sources', 'pulls');
    for (const dir of [
      join(run, 'op-old'),
      join(run, 'op-new'),
      join(run, 'keep'),
      join(pulls, 'pull-old', 'tree'),
    ]) {
      await mkdir(dir, { recursive: true });
    }
    await writeFile(join(run, 'op-old', 'password'), 'secret', { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    for (const dir of [
      join(run, 'op-old'),
      join(run, 'keep'),
      join(pulls, 'pull-old'),
    ]) {
      await utimes(dir, old, old);
    }

    const removed = await wipeLeftoverRunFiles(home.path, Date.now() - 1000);
    assert.equal(removed, 2);
    const kept = await readdir(run);
    assert.deepEqual(kept.toSorted(), ['keep', 'op-new']);
    const pulled = await readdir(pulls);
    assert.deepEqual(pulled, []);
  });
});
