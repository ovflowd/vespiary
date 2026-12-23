import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { processProject } from '../processor.mjs';
import { entriesOf, lab, submitAll } from './queue-lab.mjs';

it('asks a host that stays away less and less often about failed work', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks: [['npm', 'test']] });
  const { ctx, p, run, hooks, drain } = repo;
  hooks.check = async ref => {
    const files = await run('ls-tree', '--name-only', ref);
    return files.split('\n').includes('a') ? `1-${'b'.repeat(64)}` : 'ok';
  };
  const ids = await submitAll(repo, ['a']);
  const { entry } = await drain(ids.a);
  assert.equal(entry.state, 'failed', entry.reason);

  const bin = join(t.paths.home, 'bin');
  const log = join(t.paths.home, 'asked');
  await mkdir(bin);
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh\necho x >>'${log}'\necho 'fatal: Could not resolve host' >&2\nexit 128\n`,
    { mode: 0o755 }
  );
  ctx.env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  // Half an hour of ticks.
  for (let i = 0; i < 120; i++) {
    await processProject(ctx, p);
    t.clock.advance(15000);
  }
  const asked = await readFile(log, 'utf8');
  assert.equal(asked.split('\n').length - 1, 8);

  await rm(bin, { recursive: true });
  await run('update-ref', 'refs/heads/main', String(entry.candidate));
  t.clock.advance(600000);
  await processProject(ctx, p);
  const entries = await entriesOf(repo);
  assert.equal(entries.get(ids.a)?.state, 'landed-equivalent');
});

it('starts the pause anew once the host has answered', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks: [['npm', 'test']] });
  const { ctx, p, hooks, drain, run } = repo;
  hooks.check = async ref => {
    const files = await run('ls-tree', '--name-only', ref);
    return files.split('\n').includes('a') ? `1-${'b'.repeat(64)}` : 'ok';
  };
  const ids = await submitAll(repo, ['a']);
  await drain(ids.a);
  const { git } = t.services;
  const mapping = git.getMapping.bind(git);
  const start = t.clock.now();
  /** @type {number[]} */
  const asked = [];
  git.getMapping = async id => {
    asked.push((t.clock.now() - start) / 1000);
    if (asked.length % 2) {
      throw new Error('git.test did not answer');
    }
    return mapping(id);
  };
  for (let i = 0; i < 8; i++) {
    await processProject(ctx, p);
    t.clock.advance(15000);
  }
  assert.deepEqual(asked, [0, 15, 30, 45, 60, 75, 90, 105]);
});
