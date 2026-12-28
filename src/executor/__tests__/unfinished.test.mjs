import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { git } from '#test/executor.mjs';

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
    for (const reason of ['usage limit', 'attempt failed']) {
      it(`archives earlier node drafts after ${reason}`, async t => {
        const { source, manager, deps } = await setup(t, isolated);
        const repo = project(source);
        const { root, gitDir } = await manager.prepare(task, repo);
        assert.ok(gitDir);
        await writeFile(join(root, 'README.md'), 'staged');
        git(root, ['add', 'README.md']);
        const index = await readFile(join(gitDir, 'index'));
        await writeFile(join(root, 'only-copy'), 'draft');
        const next = await manager.prepare(retry('b', false, reason), repo);
        assert.equal(next.recovered, false);
        assert.equal(git(root, ['status', '--porcelain']), '');
        const saved = await archived(deps.paths.job(task.id).dir);
        const archivedIndex = await readFile(join(saved, '..', 'index'));
        assert.deepEqual(archivedIndex, index);
        const contents = await readFile(join(saved, 'only-copy'), 'utf8');
        assert.equal(contents, 'draft');
      });
    }
  });
}
