import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { ROOT, readText } from '#test/repo.mjs';

import { acceptsMessage, isConventional } from '../commit-message.mjs';

const script = join(ROOT, 'scripts/commit-message.mjs');

it('accepts Conventional Commit subjects only', () => {
  for (const subject of [
    'feat: add a thing',
    'fix(queue): keep the rank on retry',
    'build(deps)!: drop Node.js 22',
    'revert: take the change back',
  ]) {
    assert.ok(isConventional(subject), subject);
  }
  for (const subject of [
    '',
    'Add a thing',
    'feature: add a thing',
    'feat : add a thing',
    'feat:add a thing',
    'feat(): add a thing',
    'Fix: a thing',
    'Revert "feat: add a thing"',
  ]) {
    assert.ok(!isConventional(subject), subject);
  }
});

it('reads past comments and lets the messages Git writes through', () => {
  assert.ok(acceptsMessage('# Please enter the message\n\nfix: a thing\n'));
  assert.ok(acceptsMessage("Merge branch 'main'\n"));
  assert.ok(acceptsMessage('fixup! fix: a thing\n'));
  assert.ok(!acceptsMessage('a thing\n\nfix: in the body\n'));
});

it('fails the hook on a subject it refuses', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'commit-msg-'));
  const file = join(dir.path, 'message');
  for (const [message, status] of /** @type {const} */ ([
    ['fix: a thing\n', 0],
    ['a thing\n', 1],
  ])) {
    await writeFile(file, message);
    const result = spawnSync(process.execPath, [script, file]);
    assert.equal(result.status, status, message);
  }
});

it('checks every commit of a history but merges', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'commit-log-'));
  const git = (/** @type {string[]} */ ...args) =>
    execFileSync('git', args, {
      cwd: dir.path,
      env: {
        PATH: process.env.PATH,
        HOME: dir.path,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.org',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.org',
      },
    });
  const check = () =>
    spawnSync(process.execPath, [script, '--history'], {
      cwd: dir.path,
      encoding: 'utf8',
    });
  git('init', '--quiet');
  git('commit', '--quiet', '--allow-empty', '-m', 'feat: start');
  assert.equal(check().status, 0);
  git('commit', '--quiet', '--allow-empty', '-m', 'oops');
  const result = check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /oops/);
});

it('runs from the commit-msg hook and in CI', async () => {
  const hook = await readText('.husky/commit-msg');
  assert.equal(hook, 'node scripts/commit-message.mjs "$1"\n');
  const ci = await readText('.github/workflows/ci.yml');
  assert.match(ci, /run: node scripts\/commit-message\.mjs --history\n/);
});
