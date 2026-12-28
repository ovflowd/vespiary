import assert from 'node:assert/strict';
import { it, mock } from 'node:test';

import { controls } from '#git/queue/control.mjs';

mock.module('#git/queue/control.mjs', {
  namedExports: { controls, control: async () => {} },
});
mock.module('#git/queue/merge.mjs', {
  namedExports: {
    lanes: async () => [
      {
        project: 'web',
        base: 'main',
        entries: [
          { id: 'j_open', review: 'j_check', state: 'waiting', head: 'a' },
          { id: 'j_gone', review: 'j_old', state: 'removed', head: 'b' },
        ],
      },
      { project: 'web', base: 'release', entries: [] },
    ],
  },
});
const { MERGE_ROUTES } = await import('../routes/merge-queue.mjs');

it('names removed work without looking up its review, and work it refused', async () => {
  /** @type {string[]} */
  let asked = [];
  const refusal = {
    id: 'j_refused',
    project: 'web',
    reason: 'Queue dependencies first',
  };
  const ctx = {
    services: {
      ci: { results: async () => new Map([['weba', { state: 'passing' }]]) },
      projects: { get: async () => ({ id: 'web' }) },
      jobs: {
        workBases: async () => new Map([['j_refused', 'release']]),
        refusals: async () => [refusal, { ...refusal, project: 'gone' }],
        /**
         * @param {string[]} ids - Jobs and reviews
         * @returns {Promise<Map<string, {title?: string, parentId?: string, verdict?: string}>>}
         */
        mergeLabels: async ids => {
          asked = ids;
          return new Map([
            ['j_open', { title: 'Open work' }],
            ['j_check', { verdict: 'APPROVED' }],
            ['j_gone', { title: 'Removed work', parentId: 'j_parent' }],
          ]);
        },
      },
    },
  };
  const list = /** @type {any} */ (MERGE_ROUTES[0]).handler;
  const [queue, release] = await list(ctx);
  assert.deepEqual(queue.refused, []);
  assert.deepEqual(release.refused, [{ ...refusal, base: 'release' }]);
  assert.deepEqual(asked, ['j_open', 'j_check', 'j_gone']);
  const [open, gone] = queue.entries;
  assert.equal(open.title, 'Open work');
  assert.equal(open.verdict, 'APPROVED');
  assert.equal(open.ci.state, 'passing');
  assert.equal(gone.title, 'Removed work');
  assert.equal(gone.parentId, 'j_parent');
  assert.equal(gone.verdict, undefined);
});
