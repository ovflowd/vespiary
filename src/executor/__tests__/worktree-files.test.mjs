import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createPaths } from '#core/paths.mjs';

import { MERGE_FILE, readMerge } from '../merge-work.mjs';
import { rebuiltHome } from '../review-folders.mjs';
import { writeWorktreeFile } from '../worktree-files.mjs';

const SECRET = 'made-up secret of the daemon';
const ID = 'a'.repeat(40);
const SAVED = {
  tree: ID,
  base: ID,
  ours: 'HEAD',
  entries: [`100644 ${ID} 1\tfile`],
  checkedOut: true,
  complete: false,
};
const linux = { skip: process.platform !== 'linux' && 'Linux only' };

/** @import {TestContext} from 'node:test' */
/**
 * @param {TestContext} t - Cleanup
 * @returns {Promise<{ root: string; gitDir: string; daemon: string; file: string; }>}
 */
const setup = async t => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-worktree-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gitDir = join(root, 'repo/.git/worktrees/job');
  const daemon = join(root, 'daemon');
  await mkdir(gitDir, { recursive: true });
  await mkdir(daemon);
  await writeFile(join(daemon, 'key'), SECRET);
  return { root, gitDir, daemon, file: join(gitDir, MERGE_FILE) };
};

describe('the merge saved in a worktree', () => {
  it('is read as the daemon wrote it', async t => {
    const { gitDir } = await setup(t);
    const none = await readMerge(gitDir);
    assert.equal(none, null);
    await writeWorktreeFile(gitDir, MERGE_FILE, JSON.stringify(SAVED));
    const saved = await readMerge(gitDir);
    assert.deepEqual(saved, SAVED);
  });

  it('is refused in any other form', async t => {
    const { gitDir, file } = await setup(t);
    for (const change of [
      { ours: '--output=/tmp/x' },
      { tree: '--help' },
      { base: 'HEAD' },
      { entries: ['--index-info'] },
      { entries: undefined },
    ]) {
      await writeFile(file, JSON.stringify({ ...SAVED, ...change }));
      await assert.rejects(readMerge(gitDir), /is not valid/);
    }
  });

  it(
    'is never another file, a pipe that does not end or a huge one',
    linux,
    async t => {
      const { gitDir, daemon, file } = await setup(t);
      await symlink(join(daemon, 'key'), file);
      const linked = await readMerge(gitDir).catch(error => error.message);
      assert.doesNotMatch(String(linked), /made-up/);
      await rm(file);
      execFileSync('mkfifo', [file]);
      const pipe = await readMerge(gitDir).catch(() => null);
      assert.equal(pipe, null);
      await rm(file);
      await writeFile(file, '');
      await truncate(file, 8 * 1024 ** 3);
      await assert.rejects(readMerge(gitDir), /is not valid/);
    }
  );
});

it('follows no link in the place of the Git folder', linux, async t => {
  const { root, gitDir, daemon } = await setup(t);
  await writeFile(join(daemon, MERGE_FILE), SECRET);
  const worktrees = join(root, 'repo/.git/worktrees');
  await rm(gitDir, { recursive: true });
  await symlink(daemon, gitDir);
  await assert.rejects(writeWorktreeFile(gitDir, MERGE_FILE, 'x'));
  await mkdir(join(daemon, 'job'));
  await rename(worktrees, `${worktrees}-old`);
  await symlink(daemon, worktrees);
  await assert.rejects(writeWorktreeFile(gitDir, 'MERGE_HEAD', 'x'));
  const names = await readdir(join(daemon, 'job'));
  assert.deepEqual(names, []);
  const kept = await readFile(join(daemon, MERGE_FILE), 'utf8');
  assert.equal(kept, SECRET);
});

it("builds the home of a review again from what it reads and its own job's folder", () => {
  const paths = createPaths('/srv/home');
  const args = rebuiltHome('/srv/home/jobs/j_1/scratch');
  assert.deepEqual(args.slice(0, 2), ['--tmpfs', paths.home]);
  assert.deepEqual(args.slice(-3), [
    '--ro-bind',
    '/srv/home/jobs/j_1',
    '/srv/home/jobs/j_1',
  ]);
  for (const name of [
    'master.key',
    'accounts',
    'jobs',
    'vespiary.db',
    '.ssh',
  ]) {
    assert.ok(!args.includes(join(paths.home, name)), name);
  }
  const nested = rebuiltHome('/srv/home/jobs/j_1/scratch-2/export');
  assert.deepEqual(nested, args);
  assert.deepEqual(rebuiltHome('/tmp/scratch'), []);
});
