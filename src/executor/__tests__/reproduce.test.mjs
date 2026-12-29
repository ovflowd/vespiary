import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { minimalEnv, runCommand } from '#core/process.mjs';

import { installComparison } from '../review-home.mjs';

it('runs the same test in three scratch exports and stops after four attempts', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'compare-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const head = 'a'.repeat(40);
  const prior = 'b'.repeat(40);
  const base = 'c'.repeat(40);
  const helper = join(scratch, 'home', 'reproduce.mjs');
  await mkdir(join(scratch, 'home'));
  await installComparison(join(scratch, 'home'), [head, prior, base]);
  for (const dir of ['export', prior, base]) {
    const folder = join(scratch, dir, 'src');
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, 'check.mjs'),
      `process.exit(${Number(dir === 'export')})`
    );
  }
  const options = {
    cwd: join(scratch, 'export', 'src'),
    env: minimalEnv(process.env),
    timeoutMs: 10000,
  };
  const args = [helper, process.execPath, 'check.mjs'];
  const first = await runCommand(process.execPath, args, options);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), {
    command: `${process.execPath} check.mjs`,
    head: { sha: head, exit: 1 },
    previous: { sha: prior, exit: 0 },
    base: { sha: base, exit: 0 },
  });
  await rm(join(scratch, prior), { recursive: true });
  for (let i = 0; i < 3; i++) {
    const attempt = await runCommand(process.execPath, args, options);
    assert.equal(JSON.parse(attempt.stdout).previous, null);
  }
  const exhausted = await runCommand(process.execPath, args, options);
  assert.match(exhausted.stderr, /budget exhausted/);
});
