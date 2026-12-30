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

it('preserves revision roles when comparison pins coincide or are missing', async t => {
  const head = 'a'.repeat(40);
  const base = 'c'.repeat(40);
  for (const [
    label,
    previous,
    original,
    expectedPrevious,
    expectedBase,
  ] of /** @type {const} */ ([
    ['previous unavailable', null, base, null, base],
    ['previous is current', head, base, null, base],
    ['base is current', base, head, base, null],
    ['previous is base', base, base, base, base],
  ])) {
    await t.test(label, async () => {
      const scratch = await mkdtemp(join(tmpdir(), 'compare-'));
      t.after(() => rm(scratch, { recursive: true, force: true }));
      const home = join(scratch, 'home');
      await mkdir(home);
      const checkout = join(scratch, 'export');
      await mkdir(checkout);
      await mkdir(join(scratch, base));
      await installComparison(home, [head, previous, original]);
      const result = await runCommand(
        process.execPath,
        [
          join(home, 'reproduce.mjs'),
          process.execPath,
          '-e',
          'process.exit(0)',
        ],
        { cwd: checkout, env: minimalEnv(process.env), timeoutMs: 10000 }
      );
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        command: `${process.execPath} -e process.exit(0)`,
        head: { sha: head, exit: 0 },
        previous: expectedPrevious ? { sha: expectedPrevious, exit: 0 } : null,
        base: expectedBase ? { sha: expectedBase, exit: 0 } : null,
      });
      assert.equal(result.stderr.split('Testing').length - 1, 2);
    });
  }
});

it(
  'records unknown when a focused test reaches the sandbox deadline',
  { concurrency: true },
  async t => {
    const head = 'a'.repeat(40);
    const previous = 'b'.repeat(40);
    const base = 'c'.repeat(40);
    await Promise.all(
      /** @type {const} */ ([
        ['head', 'export', 'exit zero on SIGTERM'],
        ['previous', previous, 'finish late after SIGTERM'],
        ['base', base, 'exit zero on SIGTERM'],
      ]).map(([role, slow, behavior]) =>
        t.test(`revision=${role}, behavior=${behavior}`, async () => {
          const scratch = await mkdtemp(join(tmpdir(), 'compare-'));
          t.after(() => rm(scratch, { recursive: true, force: true }));
          const home = join(scratch, 'home');
          await mkdir(home);
          await installComparison(home, [head, previous, base]);
          for (const dir of ['export', previous, base]) {
            const folder = join(scratch, dir);
            await mkdir(folder);
            const onTerm =
              behavior === 'exit zero on SIGTERM' ? 'process.exit(0)' : '';
            await writeFile(
              join(folder, 'check.mjs'),
              dir === slow
                ? `process.on('SIGTERM', () => { ${onTerm} }); setTimeout(() => process.exit(0), 35000);`
                : 'process.exit(0);'
            );
          }
          const result = await runCommand(
            process.execPath,
            [join(home, 'reproduce.mjs'), process.execPath, 'check.mjs'],
            {
              cwd: join(scratch, 'export'),
              env: minimalEnv(process.env),
              timeoutMs: 45000,
            }
          );
          assert.equal(result.code, 0, result.stderr);
          assert.match(result.stderr, /Timed out after 30000 ms/);
          const observations = JSON.parse(result.stdout);
          for (const [name, sha] of Object.entries({ head, previous, base })) {
            assert.deepEqual(observations[name], {
              sha,
              exit: name === role ? null : 0,
            });
          }
        })
      )
    );
  }
);
