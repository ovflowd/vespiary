import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { jailHome } from '#executor/__tests__/fixtures/jail-home.mjs';
import { JailError, useJail } from '#executor/git-jail/index.mjs';
import { createSourceGit } from '#sources/git.mjs';
import { git } from '#test/executor.mjs';

import {
  changedFiles,
  filePatch,
  hasCommit,
  plainGitDir,
} from '../range-diff.mjs';
/** @import { SourceGit } from '../../sources/types.d.ts' */
/** @import { Paths } from '../../core/types.d.ts' */

/**
 * A diff repository that borrows the objects of a clone jobs write to, and a
 * commit of a job in it.
 *
 * @param {NonNullable<Awaited<ReturnType<typeof jailHome>>>} h - Workspaces
 * @returns {Promise<{ deps: { git: SourceGit; paths: Paths; }; plain: string; range: { base: string; head: string; }; }>} The dependencies, folders and commits of the diff.
 */
const diffs = async h => {
  const mine = await h.prepare('j_mine');
  await writeFile(join(mine.root, 'new.txt'), 'new\n');
  git(mine.root, ['add', 'new.txt']);
  git(mine.root, ['commit', '-q', '-m', 'job']);
  const head = git(mine.root, ['rev-parse', 'HEAD']);
  const deps = { git: createSourceGit(h.deps.env), paths: h.paths };
  const objects = join(String(mine.commonDir), 'objects');
  const plain = await plainGitDir(deps, h.project.id, objects);

  return { deps, plain, range: { base: String(mine.baseCommit), head } };
};

describe('the diff of a range where jobs have a user of their own', () => {
  it('reads the objects that jobs can write in the jail only', async t => {
    const h = await jailHome(t, { sandbox: false });
    assert.ok(h);
    const { deps, plain, range } = await diffs(h);
    const broken = join(h.home, 'broken');
    await writeFile(
      broken,
      '#!/bin/sh\necho "bwrap: setting up uid map: Permission denied" >&2\nexit 1\n',
      { mode: 0o700 }
    );
    useJail(h.paths, broken);
    // Outside the jail each of these would answer.
    for (const read of [
      () => changedFiles(deps, plain, range),
      () => hasCommit(deps, plain, range.head),
      () => filePatch(deps, plain, range, { path: 'new.txt', binary: false }),
    ]) {
      await assert.rejects(read(), error => {
        assert.ok(error instanceof JailError, String(error));
        assert.match(error.message, /Permission denied/);
        return true;
      });
    }
  });

  it('shows the same in the jail as without it', async t => {
    const h = await jailHome(t);
    if (!h) {
      // `jailHome` marked the test as skipped, with why bubblewrap cannot run.
      return;
    }
    const { deps, plain, range } = await diffs(h);
    const files = await changedFiles(deps, plain, range);
    assert.deepEqual(files, [
      {
        path: 'new.txt',
        additions: 1,
        deletions: 0,
        binary: false,
        status: 'add',
      },
    ]);
    const found = await hasCommit(deps, plain, range.head);
    assert.equal(found, true);
    const { patch } = await filePatch(deps, plain, range, files[0]);
    assert.match(patch, /^\+new$/m);
  });
});
