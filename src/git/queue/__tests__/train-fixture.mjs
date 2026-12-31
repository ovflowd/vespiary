/** @import { Project, Job } from '#services/models.d.ts' */
/** @import { QueueEvidence } from './types.d.ts' */
/** @import { Entry } from '../types.d.ts' */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { asDaemonReview } from '#test/daemon-review.mjs';
import { addOwner } from '#test/services.mjs';

import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { readLane } from '../state.mjs';
import { repository } from './merge-repo.mjs';
import { completeQueuedJob, createQueueProject } from './queue-fixture.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { QueueJobLinks } from './types.d.ts' */

/** @param {TestServices} t - Manual clock and store
 * @param {object} [policy] - Additional settings
 * @returns {Promise<{ p: Project; add: (commit?: string, branch?: string, baseCommit?: string | null, { parentId, depends }?: QueueJobLinks) => Promise<string>; finish: (resultSummary: string, metadata: QueueEvidence) => Promise<Job>; step: (id?: string) => Promise<Entry>; ctx: ModuleContext; input: { project: string; title: string; prompt: string; }; actor: { by: string; }; source: string; run: (...args: string[]) => Promise<string>; head: string; base: string; moved: string; }>}
 */
const setup = async (t, policy = {}) => {
  const repo = await repository(t.paths.home);
  const { source, head } = repo;
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      ...t,
      isLeader: () => true,
      verifyLeader: async () => true,
      log: console,
      requiredChecks: async () => async () => true,
    })
  );
  await addOwner(t, 'operator');
  const { queue } = t.services;
  const p = await createQueueProject(t.services, source, {
    review: { enabled: false },
    land: { enabled: true, requireSignature: false, ...policy },
  });
  const actor = { by: 'test' };
  const input = { project: p.id, title: 'work', prompt: 'edit' };
  const finish = completeQueuedJob(queue, source);
  /** @param {string} [commit] - Reviewed revision
   * @param {string} [branch] - Published branch
   * @param {string|null} [baseCommit] - Original checkout
   * @param {QueueJobLinks} [links] - Continued work and queue dependencies
   * @returns {Promise<string>}
   */
  const add = async (
    commit = head,
    branch = 'topic',
    baseCommit = repo.base,
    { parentId, depends } = {}
  ) => {
    const work = await queue.enqueue({ ...input, parentId }, actor);
    await finish('Done', {
      commit,
      baseCommit,
      pushed: true,
      mergeBranch: branch,
    });
    const queued = await queue.enqueue(
      { ...input, kind: 'review', parentId: work.id, mode: 'ro' },
      { by: 'person:operator' }
    );
    await asDaemonReview(t.store, queued.id);
    await finish('APPROVED', { baseCommit: commit });
    await control(ctx, { action: 'add', id: work.id, depends }, 'owner', true);
    return work.id;
  };
  /**
   * @param {string} [id] - Select the processed entry
   * @returns {Promise<Entry>}
   */
  const step = async id => {
    await processProject(ctx, p);
    const lane = await readLane(ctx, p);

    return lane.entries.find(e => e.id === id) ?? lane.entries[0];
  };
  return { ...repo, p, add, finish, step, ctx, input, actor };
};
/**
 * @param {TestServices} t - Fixture
 * @returns {Promise<{ reviewed: string; copy: string; different: string; p: Project; add: (commit?: string, branch?: string, baseCommit?: string | null, { parentId, depends }?: QueueJobLinks) => Promise<string>; finish: (resultSummary: string, metadata: QueueEvidence) => Promise<Job>; step: (id?: string) => Promise<Entry>; ctx: ModuleContext; input: { project: string; title: string; prompt: string; }; actor: { by: string; }; source: string; run: (...args: string[]) => Promise<string>; head: string; base: string; moved: string; }>}
 */
const patches = async t => {
  const repo = await setup(t);
  const { run, base } = repo;
  const path = join(t.paths.home, 'content');
  /** @param {string} content - File text
   * @param {string} message - Distinct commit
   * @returns {Promise<string>}
   */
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
};

/** @param {Awaited<ReturnType<typeof setup>>} repo - Fixture
 * @param {string} parent - Starting commit
 * @param {string} file - Added path
 * @returns {Promise<string>}
 */
const addFile = async ({ run }, parent, file) => {
  const blob = await run('hash-object', '-w', '/dev/null');
  await run('read-tree', parent);
  await run('update-index', '--add', '--cacheinfo', '100644', blob, file);
  const tree = await run('write-tree');
  const commit = await run('commit-tree', tree, '-p', parent, '-m', file);
  await run('branch', file, commit);
  return commit;
};

export { addFile, patches, setup };
