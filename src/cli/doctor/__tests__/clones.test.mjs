/** @import { BootstrapConfig } from '#config/types.d.ts' */

import assert from 'node:assert/strict';
import { mkdir, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { git } from '#test/executor.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { clonesCheck } from '../clones.mjs';

describe('the check of the project clones', () => {
  it('names the files a stopped machine left empty', async () => {
    await using home = await tempDirectory('vespiary-doctor-clones-');
    const config = /** @type {BootstrapConfig} */ ({ home: home.path });
    const none = await clonesCheck(config);
    const repo = join(home.path, 'repos', 'demo');
    await mkdir(repo, { recursive: true });
    git(repo, ['init', '--quiet', '-b', 'main']);
    await writeFile(join(repo, 'a'), 'a\n');
    git(repo, ['add', 'a']);
    git(repo, ['commit', '--quiet', '-m', 'a']);
    const sound = await clonesCheck(config);
    await writeFile(join(repo, '.git', 'refs', 'heads', 'cut'), '');
    const object = join(repo, '.git', 'objects', 'ab', 'c'.repeat(38));
    await mkdir(join(object, '..'), { recursive: true });
    await writeFile(object, 'x');
    await truncate(object);

    const damaged = await clonesCheck(config);

    assert.deepEqual([none.status, sound.status], ['ok', 'ok']);
    assert.equal(damaged.status, 'fail');
    assert.deepEqual(damaged.data?.files, [
      `demo: objects/ab/${'c'.repeat(38)}`,
      'demo: refs/heads/cut',
    ]);
  });
});
