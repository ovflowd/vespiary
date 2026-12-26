import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { generateSshKey, keyTools } from '../../keys.mjs';
import { fastForward } from '../fast-forward.mjs';
import { repository } from './merge-repo.mjs';

it('rejects unsigned candidates and fences a concurrent update at push time', async () => {
  await using t = await createTestServices();
  const { source, base, head, moved, run } = await repository(t.paths.home);
  const target = {
    source,
    base: 'main',
    branch: 'topic',
    expected: base,
    head,
    reviewed: head,
    reviewedBase: base,
    verify: true,
  };
  const options = {
    cwd: join(t.paths.home, 'verify'),
    env: { PATH: process.env.PATH ?? '', HOME: t.paths.home },
  };
  await mkdir(options.cwd);
  await assert.rejects(
    fastForward(options, target, async () => {}),
    /Unsigned/
  );
  options.cwd = join(t.paths.home, 'race');
  await mkdir(options.cwd);
  const result = await fastForward(
    options,
    { ...target, verify: false },
    async () => {
      await run('push', source, `${moved}:refs/heads/main`);
    }
  );
  assert.equal(result?.confirmed, false);
  const sha = await run('rev-parse', 'main');
  assert.equal(sha, moved);
  options.cwd = join(t.paths.home, 'divergent');
  await mkdir(options.cwd);
  await assert.rejects(
    fastForward(
      options,
      { ...target, verify: false, expected: moved },
      async () => {}
    ),
    /tested base/
  );
});

it('preserves both SSH signatures and IDs on a direct fast-forward', async () => {
  await using t = await createTestServices();
  const { run, base, source } = await repository(t.paths.home);
  const { privateKey, publicKey } = await generateSshKey(keyTools(), 'test');
  const key = join(t.paths.home, 'test-key');
  await writeFile(key, privateKey, { mode: 0o600 });
  const tree = await run('rev-parse', `${base}^{tree}`);
  /**
   * @param {string} parent - Prior commit
   * @returns {Promise<string>}
   */
  const sign = parent =>
    run(
      '-c',
      'gpg.format=ssh',
      '-c',
      `user.signingkey=${key}`,
      'commit-tree',
      '-S',
      tree,
      '-p',
      parent,
      '-m',
      'signed'
    );
  const first = await sign(base);
  const head = await sign(first);
  await run('branch', '-f', 'topic', head);
  const cwd = join(t.paths.home, 'direct');
  await mkdir(cwd);
  const result = await fastForward(
    {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: t.paths.home,
        TMPDIR: t.paths.home,
      },
    },
    {
      source,
      base: 'main',
      branch: 'topic',
      expected: base,
      head,
      reviewed: head,
      reviewedBase: base,
      method: 'direct',
      verify: true,
      publicKey,
    },
    async () => {}
  );
  assert.equal(result?.confirmed, true);
  const landed = await run('rev-list', `${base}..main`);
  assert.equal(landed, `${head}\n${first}`);
});
