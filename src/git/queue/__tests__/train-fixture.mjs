import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { addOwner } from '#test/services.mjs';

import { control, readLane } from '../merge.mjs';
import { digest } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import { repository } from './merge-repo.mjs';

/** @param {import('#test/types.d.ts').TestServices} t - Manual clock and store
 * @param {object} [policy] - Additional settings */
async function setup(t, policy = {}) {
  const repo = await repository(t.paths.home);
  const { source, head } = repo;
  const ctx = /** @type {import('#src/types.d.ts').ModuleContext} */ (
    /** @type {unknown} */ ({
      ...t,
      isLeader: () => true,
      verifyLeader: async () => true,
      log: console,
      requiredChecks: async () => async () => true,
    })
  );
  await addOwner(t, 'operator');
  const { projects, queue } = t.services;
  const p = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      review: { enabled: false },
      land: { enabled: true, requireSignature: false, ...policy },
    },
  });
  const actor = { by: 'test' };
  const input = { project: p.id, title: 'work', prompt: 'edit' };
  /** @param {string} resultSummary - Agent response
   * @param {object} metadata - Git evidence */
  async function finish(resultSummary, metadata) {
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job);
    await queue.complete(job.id, job.leaseToken, {
      resultSummary,
      metadata: { mergeSource: digest(source), ...metadata },
    });
  }
  /** @param {string} [commit] - Reviewed revision
   * @param {string} [branch] - Published branch
   * @param {string|null} [baseCommit] - Original checkout
   * @param {{parentId?:string,depends?:string[]}} [links] - Continued work and queue dependencies */
  async function add(
    commit = head,
    branch = 'topic',
    baseCommit = repo.base,
    { parentId, depends } = {}
  ) {
    const work = await queue.enqueue({ ...input, branch, parentId }, actor);
    await finish('Done', {
      commit,
      baseCommit,
      pushed: true,
      mergeBranch: branch,
    });
    await queue.enqueue(
      { ...input, kind: 'review', parentId: work.id, mode: 'ro' },
      actor
    );
    await finish('APPROVED', { baseCommit: commit });
    await control(ctx, { action: 'add', id: work.id, depends }, 'owner', true);
    return work.id;
  }
  /** @param {string} [id] - Select the processed entry */
  async function step(id) {
    await processProject(ctx, p);
    const lane = await readLane(ctx, p);
    return lane.entries.find(e => e.id === id) ?? lane.entries[0];
  }
  return { ...repo, p, add, finish, step, ctx, input, actor };
}
/** @param {import('#test/types.d.ts').TestServices} t - Fixture */
async function patches(t) {
  const repo = await setup(t);
  const { run, base } = repo;
  const path = join(t.paths.home, 'content');
  /** @param {string} content - File text
   * @param {string} message - Distinct commit */
  async function commit(content, message) {
    await writeFile(path, content);
    const blob = await run('hash-object', '-w', path);
    await run('read-tree', base);
    await run('update-index', '--add', '--cacheinfo', '100644', blob, 'new');
    const tree = await run('write-tree');
    return run('commit-tree', tree, '-p', base, '-m', message);
  }
  const reviewed = await commit('hello world', 'reviewed');
  const copy = await commit('hello world', 'copy');
  const different = await commit('helloworld', 'different');
  await run('branch', '-f', 'topic', reviewed);
  return { ...repo, reviewed, copy, different };
}

/** @param {Awaited<ReturnType<typeof setup>>} repo - Fixture
 * @param {string} parent - Starting commit
 * @param {string} file - Added path */
async function addFile({ run }, parent, file) {
  const blob = await run('hash-object', '-w', '/dev/null');
  await run('read-tree', parent);
  await run('update-index', '--add', '--cacheinfo', '100644', blob, file);
  const tree = await run('write-tree');
  const commit = await run('commit-tree', tree, '-p', parent, '-m', file);
  await run('branch', file, commit);
  return commit;
}

export { addFile, patches, setup };
