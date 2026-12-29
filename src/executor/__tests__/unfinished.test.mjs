import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { git } from '#test/executor.mjs';

import { createWorkspaceManager } from '../workspace.mjs';
import { completion, job, project, setup } from './workspace-fixture.mjs';

/** @import { Job } from '#services/types.d.ts' */

const task = job('j_draft', {
  title: 'draft',
  kind: 'agent',
  leaseNode: 'a',
  metadata: {},
});
/** @param {string} node
 * @param {boolean} fresh
 * @param {string} [reason]
 * @returns {Job} Retry on node A */
const retry = (node, fresh, reason = 'cancelled') => ({
  ...task,
  metadata: { unfinished: { id: task.id, node, fresh, reason } },
});

/** @param {string} dir - Private job folder
 * @returns {Promise<string>} Saved working files */
async function archived(dir) {
  const entries = await readdir(dir);
  const saved = entries.filter(name => name.startsWith('retained-'));
  assert.equal(saved.length, 1);
  return join(dir, saved[0], 'files');
}

for (const isolated of [false, true]) {
  describe(`unfinished work (isolated ${isolated})`, () => {
    it(
      'rolls back a partial archive before a normal retry',
      {
        skip: process.platform !== 'linux' || process.getuid?.() === 0,
      },
      async t => {
        const { source, manager, deps } = await setup(t, isolated);
        const subdir = join(source, 'sub');
        await mkdir(subdir);
        await writeFile(join(subdir, 'file'), 'keep');
        git(source, ['add', 'sub']);
        git(source, ['commit', '-m', 'add subdir']);
        const repo = project(subdir);
        const first = await manager.prepare(task, repo);
        const { root } = first;
        const output = join(root, 'z-output');
        await mkdir(output, { mode: 0o555 });
        await writeFile(join(root, 'README.md'), 'staged draft');
        git(root, ['add', 'README.md']);
        await writeFile(join(root, 'README.md'), 'working draft');
        await manager.saveUnfinished(first, task, repo);
        await assert.rejects(manager.prepare(retry('a', true), repo), {
          code: 'EACCES',
        });
        const saved = await archived(deps.paths.job(task.id).dir);
        const archivedDraft = await readFile(join(saved, 'README.md'), 'utf8');
        assert.equal(archivedDraft, 'working draft');
        await assert.rejects(readFile(join(root, 'README.md')), {
          code: 'ENOENT',
        });
        await assert.rejects(
          manager.saveUnfinished(first, task, repo),
          /replacement is pending/
        );
        const next = retry('a', false, 'attempt failed');
        const restarted = createWorkspaceManager({ ...deps, isolated });
        const workspace = await restarted.prepare(next, repo);
        assert.equal(workspace.recovered, true);
        assert.equal(git(root, ['show', ':README.md']), 'staged draft');
        const workingDraft = await readFile(join(root, 'README.md'), 'utf8');
        assert.equal(workingDraft, 'working draft');
        await writeFile(join(root, 'new'), 'new');
        const result = await restarted.finalize({
          ...completion,
          workspace,
          job: next,
        });
        assert.equal(result.error, null);
        assert.equal(
          git(root, [
            'diff',
            '--name-status',
            String(workspace.baseCommit),
            'HEAD',
          ]),
          'M\tREADME.md\nA\tnew'
        );
      }
    );
    for (const withMetadata of [true, false]) {
      it(`finishes a reset after the draft has been archived (retry metadata ${withMetadata})`, async t => {
        const { source, manager, deps } = await setup(t, isolated);
        const repo = project(source);
        const { root, gitDir } = await manager.prepare(task, repo);
        assert.ok(gitDir);
        const path = join(root, 'README.md');
        await writeFile(path, 'old draft');
        const lock = join(gitDir, 'index.lock');
        await writeFile(lock, '', { flag: 'wx' });
        await assert.rejects(
          manager.prepare(retry('a', true), repo),
          /index.lock/
        );
        await unlink(lock);
        await assert.rejects(readFile(path), { code: 'ENOENT' });
        const workspace = await manager.prepare(
          withMetadata ? retry('a', false, 'attempt failed') : task,
          repo
        );
        assert.equal(workspace.recovered, withMetadata ? false : undefined);
        assert.equal(git(root, ['status', '--porcelain']), '');
        const saved = await archived(deps.paths.job(task.id).dir);
        const contents = await readFile(join(saved, 'README.md'), 'utf8');
        assert.equal(contents, 'old draft');
      });
    }
    for (const fresh of [true, false]) {
      it(`keeps upstream files after replacing a pending merge (fresh ${fresh})`, async t => {
        const { source, manager } = await setup(t, isolated);
        const repo = project(source);
        const first = await manager.prepare(task, repo);
        const { root } = first;
        await writeFile(join(root, 'draft'), 'draft');
        await manager.saveUnfinished(first, task, repo);
        await writeFile(join(source, 'upstream'), 'upstream');
        git(source, ['add', '.']);
        git(source, ['commit', '-m', 'advance']);
        const pending = await manager.prepare(task, repo);
        assert.equal(
          git(root, ['rev-parse', 'MERGE_HEAD']),
          pending.baseCommit
        );
        await manager.saveUnfinished(pending, task, repo);
        const next = retry(fresh ? 'a' : 'b', fresh);
        const workspace = await manager.prepare(next, repo);
        assert.equal(workspace.recovered, false);
        await writeFile(join(root, 'new'), 'new');
        const result = await manager.finalize({
          ...completion,
          workspace,
          job: next,
        });
        assert.equal(result.error, null);
        assert.equal(
          git(root, [
            'diff',
            '--name-status',
            String(pending.baseCommit),
            'HEAD',
          ]),
          'A\tnew'
        );
      });
      it(`preserves ignored nested repositories across retries (fresh ${fresh})`, async t => {
        const { source, manager, deps } = await setup(t, isolated);
        await writeFile(join(source, '.gitignore'), 'vendor/\n');
        git(source, ['add', '.']);
        git(source, ['commit', '-m', 'ignore']);
        const repo = project(source);
        const first = await manager.prepare(task, repo);
        const { root } = first;
        const vendor = join(root, 'vendor');
        await mkdir(vendor);
        git(vendor, ['init', '-b', 'main']);
        await writeFile(join(vendor, 'private'), 'private');
        await writeFile(join(root, 'draft'), 'staged');
        git(root, ['add', 'draft']);
        await writeFile(join(root, 'draft'), 'draft');
        await manager.saveUnfinished(first, task, repo);
        assert.equal(git(root, ['show', ':draft']), 'staged');
        const next = await manager.prepare(retry('a', fresh), repo);
        assert.equal(next.recovered, !fresh);
        await assert.rejects(readFile(join(vendor, 'private')), {
          code: 'ENOENT',
        });
        const saved = await archived(deps.paths.job(task.id).dir);
        const contents = await readFile(
          join(saved, 'vendor', 'private'),
          'utf8'
        );
        assert.equal(contents, 'private');
        if (fresh) {
          assert.equal(git(root, ['status', '--porcelain']), '');
        } else {
          const draft = await readFile(join(root, 'draft'), 'utf8');
          assert.equal(draft, 'draft');
        }
      });
    }
    for (const [reason, conflicted, split] of /** @type {const} */ ([
      ['usage limit', false, true],
      ['attempt failed', true, false],
    ])) {
      it(`archives earlier node drafts after ${reason} (conflicted ${conflicted}, split ${split})`, async t => {
        const { source, manager, deps } = await setup(t, isolated);
        const repo = project(source);
        const { root, gitDir } = await manager.prepare(task, repo);
        assert.ok(gitDir);
        const path = join(root, 'README.md');
        const stages = new Map();
        await writeFile(path, 'staged ours');
        git(root, ['add', 'README.md']);
        const ours = git(root, ['rev-parse', ':README.md']);
        stages.set(ours, 'staged ours');
        if (conflicted) {
          const ourTree = git(root, ['write-tree']);
          await writeFile(path, 'staged theirs');
          git(root, ['add', 'README.md']);
          stages.set(git(root, ['rev-parse', ':README.md']), 'staged theirs');
          const theirTree = git(root, ['write-tree']);
          git(root, ['read-tree', ourTree]);
          git(root, ['read-tree', '-i', '-m', 'HEAD', ourTree, theirTree]);
        }
        if (split) {
          git(root, ['update-index', '--split-index']);
        }
        await writeFile(path, 'working copy');
        const index = await readFile(join(gitDir, 'index'));
        const indexEntries = git(root, ['ls-files', '--stage']);
        await writeFile(join(root, 'only-copy'), 'draft');
        const next = await manager.prepare(retry('b', false, reason), repo);
        assert.equal(next.recovered, false);
        assert.equal(git(root, ['status', '--porcelain']), '');
        const saved = await archived(deps.paths.job(task.id).dir);
        const savedRepo = join(saved, '..');
        const archivedIndex = await readFile(join(savedRepo, 'index'));
        assert.deepEqual(archivedIndex, index);
        assert.equal(git(savedRepo, ['ls-files', '--stage']), indexEntries);
        const workingCopy = await readFile(join(saved, 'README.md'), 'utf8');
        assert.equal(workingCopy, 'working copy');
        git(source, ['prune', '--expire=now']);
        const remaining = git(source, [
          'cat-file',
          '--batch-all-objects',
          '--batch-check=%(objectname)',
        ]);
        for (const [id, value] of stages) {
          assert.ok(!remaining.split('\n').includes(id));
          assert.equal(git(savedRepo, ['cat-file', 'blob', id]), value);
        }
        const contents = await readFile(join(saved, 'only-copy'), 'utf8');
        assert.equal(contents, 'draft');
      });
    }
  });
}
