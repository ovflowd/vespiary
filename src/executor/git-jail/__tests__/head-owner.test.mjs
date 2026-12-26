import assert from 'node:assert/strict';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { it } from 'node:test';

import { leftWork } from '#executor/__tests__/fixtures/left-work.mjs';
import { git } from '#test/executor.mjs';

it("leaves the HEAD of another checkout that stands under the job's name", async t => {
  const work = await leftWork(t);
  if (!work) {
    return;
  }
  const gitDir = String(work.workspace.gitDir);
  const mine = join(work.home, 'owners-wt');
  git(join(work.common, '..'), ['worktree', 'add', '-b', 'feature', mine]);
  const before = await readFile(
    join(work.common, 'worktrees/owners-wt/HEAD'),
    'utf8'
  );

  await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  await rename(gitDir, `${gitDir}-aside`);
  await rename(join(work.common, 'worktrees/owners-wt'), gitDir);

  await assert.rejects(work.prepare());
  const after = await readFile(join(gitDir, 'HEAD'), 'utf8');
  assert.equal(after, before);
});

it('puts HEAD back where the checkout is named by a relative path', async t => {
  const work = await leftWork(t);
  if (!work) {
    return;
  }
  const gitDir = String(work.workspace.gitDir);
  const written = await readFile(join(gitDir, 'gitdir'), 'utf8');
  const named = written.trim();

  await writeFile(join(gitDir, 'gitdir'), `${relative(gitDir, named)}\n`);
  await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  await work.prepare();

  const head = await readFile(join(gitDir, 'HEAD'), 'utf8');
  assert.match(head, /refs\/heads\/vespiary\//);
});

it("does not commit onto the HEAD of another checkout under the job's name", async t => {
  const work = await leftWork(t);
  if (!work) {
    return;
  }
  const gitDir = String(work.workspace.gitDir);
  git(join(work.common, '..'), [
    'worktree',
    'add',
    '--detach',
    join(work.home, 'owners-wt'),
  ]);
  const entry = join(work.common, 'worktrees/owners-wt');
  const before = await readFile(join(entry, 'HEAD'), 'utf8');

  await rename(gitDir, `${gitDir}-aside`);
  await rename(entry, gitDir);

  const { committed, error } = await work.finalize(null);

  assert.equal(committed, false);
  assert.match(String(error), /another checkout/);
  const after = await readFile(join(gitDir, 'HEAD'), 'utf8');
  assert.equal(after, before);
});
