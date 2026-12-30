import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { runAgain } from '../queue/rerun.mjs';
import { workBases } from '../work-base.mjs';
import { by, queueSuite } from './queue-fixture.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Job } from '../types.d.ts' */
/** @typedef {Record<string, unknown>} Fields */
/** @typedef {{ source?: Fields, unrun?: boolean, make: (source: Job) => Promise<Job> }} Way */

/** @type {TestServices} */
let t;

const commit = 'a'.repeat(40);

/** Runs the only waiting job to its end.
 * @param {Job} job - Queued job
 * @param {Fields} [metadata] - What the executor recorded
 * @returns {Promise<Job>} The finished job */
const finish = async (job, metadata = {}) => {
  const lease = await t.services.queue.lease({ nodeId: 'n1' });
  assert.equal(lease?.id, job.id);
  const token = String(lease?.leaseToken);
  await t.services.queue.markRunning(job.id, token, {
    branch: job.mode === 'rw' ? `vespiary/${job.id}` : undefined,
  });
  await t.services.queue.complete(job.id, token, {
    metadata: {
      baseCommit: 'b'.repeat(40),
      ...(job.mode === 'rw' && { commit }),
      ...metadata,
    },
  });
  return t.services.jobs.get(job.id);
};

/** @param {Job} source - Finished job
 * @returns {Promise<Job>} Its copy */
const again = async source => {
  const { mode, job } = await runAgain(
    t.services,
    source.id,
    { actor: by },
    async input => {
      const copy = await t.services.queue.enqueue(input, by);
      return { job: copy, approvalRef: null };
    }
  );
  assert.equal(mode, 'new');
  return job;
};

/** @param {Job} job - Work
 * @returns {Promise<string|undefined>} The branch it can join the queue of */
const queuedFor = async job => {
  const project = await t.services.projects.get(job.projectId);
  const bases = await workBases({ store: t.store }, project, [job.id]);
  return bases.get(job.id);
};

queueSuite(
  enqueue => {
    for (const sourceKind of ['path', 'git']) {
      describe(`${sourceKind} project`, () => targets(enqueue, sourceKind));
    }
  },
  started => {
    t = started;
  }
);

/** @param {(title: string, extra?: Fields) => Promise<Job>} enqueue - Queues a job of the project
 * @param {string} sourceKind - Where the project's code comes from */
function targets(enqueue, sourceKind) {
  // Finished work would belong to its review loop first.
  beforeEach(async () => {
    const [project] = await t.services.projects.list();
    await t.services.projects.update(project.id, {
      providerOverrides: { review: { enabled: false } },
    });
    await t.store.run('UPDATE projects SET source_kind=? WHERE id=?', [
      sourceKind,
      project.id,
    ]);
  });
  for (const [relation, make] of /** @type {const} */ ([
    ['parent', (/** @type {string} */ id) => ({ parent: id })],
    ['rerunOf', null],
  ])) {
    it(`does not take the default for the target of a stored ${relation} job`, async () => {
      const first = await enqueue('for release', {
        mode: 'rw',
        baseRef: 'release',
      });
      const source = await finish(first);
      const queued = () =>
        make
          ? enqueue('made', { mode: 'rw', ...make(source.id) })
          : again(source);
      const made = await queued();
      // An earlier version stored the default branch for it.
      await t.store.run(
        'UPDATE jobs SET base_ref=?, enqueue_default=? WHERE id=?',
        ['main', 'main', made.id]
      );
      const project = await t.services.projects.get(source.projectId);
      const bases = await workBases({ store: t.store }, project, [made.id]);
      assert.equal(bases.get(made.id), undefined);
    });
  }

  /** @param {Fields} fields - Link to the source
   * @returns {Way['make']} Queues such a job */
  const add =
    fields =>
    /** @param {Job} source - Earlier work
     * @returns {Promise<Job>} New work */
    source => {
      const links = Object.entries(fields).map(([key, value]) => [
        key,
        value === 'SOURCE' ? source.id : value,
      ]);
      return enqueue('made', { mode: 'rw', ...Object.fromEntries(links) });
    };
  /** @type {Record<string, Way>} */
  const ways = {
    'sub-job': { make: add({ parent: 'SOURCE' }) },
    'sub-job of waiting work': {
      unrun: true,
      make: add({ parent: 'SOURCE' }),
    },
    'read-only sub-job': { make: add({ parent: 'SOURCE', mode: 'ro' }) },
    'follow-up': { make: add({ followUpOf: 'SOURCE' }) },
    'follow-up of waiting work': {
      unrun: true,
      make: add({ followUpOf: 'SOURCE' }),
    },
    'continued work': { make: add({ parentId: 'SOURCE' }) },
    'child of waiting work': {
      unrun: true,
      make: add({ parentId: 'SOURCE' }),
    },
    'child of read-only work': {
      source: { mode: 'ro' },
      make: add({ parentId: 'SOURCE' }),
    },
    'read-only child': { make: add({ parentId: 'SOURCE', mode: 'ro' }) },
    'review of waiting work': {
      unrun: true,
      make: add({ parentId: 'SOURCE', kind: 'review', mode: 'ro' }),
    },
    'run again': { make: again },
    'run again, read-only': { source: { mode: 'ro' }, make: again },
    'run again, review': {
      source: { mode: 'ro', kind: 'review' },
      make: again,
    },
    rerun: { make: source => t.services.queue.rerun(source.id, by) },
  };

  for (const [name, { source: fields, unrun, make }] of Object.entries(ways)) {
    it(`keeps the target of the source (${name})`, async () => {
      const source = await enqueue('source', {
        mode: 'rw',
        baseRef: 'next',
        ...fields,
      });
      if (!unrun) {
        await finish(source);
      }
      const made = await make(source);
      assert.equal(made.baseRef, 'next');
    });
  }

  describe('sources that do not name their target plainly', () => {
    it('follows a stack to the branch below it', async () => {
      const below = await enqueue('below', { mode: 'rw', baseRef: 'next' });
      await finish(below);
      const ref = `refs/heads/vespiary/${below.id}`;
      const stacked = await enqueue('stacked', { mode: 'rw', baseRef: ref });
      await finish(stacked, { baseCommit: commit, commit: 'c'.repeat(40) });
      const part = await enqueue('part', { mode: 'rw', parent: stacked.id });
      assert.equal(part.baseRef, 'next');
      await t.services.queue.cancel(part.id, by);
      const copy = await again(stacked);
      assert.equal(copy.baseRef, 'next');
    });

    it('keeps a spelling only the checkout can resolve', async () => {
      const source = await enqueue('source', { baseRef: 'origin/next' });
      const part = await enqueue('part', { mode: 'rw', parent: source.id });
      assert.equal(part.baseRef, 'origin/next');
    });

    it('keeps a branch whose own name starts with origin/', async () => {
      const baseRef = 'refs/heads/origin/next';
      const source = await enqueue('source', { baseRef });
      const part = await enqueue('part', { mode: 'rw', parent: source.id });
      assert.equal(part.baseRef, baseRef);
    });

    it('keeps the default branch of its time', async () => {
      const { projects } = t.services;
      const [project] = await projects.list();
      await projects.update(project.id, { defaultBranch: 'main' });
      const source = await enqueue('source', { mode: 'rw' });
      await finish(source);
      await projects.update(project.id, { defaultBranch: 'next' });
      const copy = await again(source);
      assert.equal(copy.baseRef, 'main');
    });

    it('does not continue the job whose branch became a target', async () => {
      const old = await enqueue('old', { mode: 'rw', baseRef: 'main' });
      await finish(old);
      const source = await enqueue('source', {
        mode: 'rw',
        baseRef: 'develop',
      });
      await finish(source, { baseCommit: commit });
      await t.store.run("UPDATE jobs SET branch='develop' WHERE id=?", [
        old.id,
      ]);
      const copy = await t.services.queue.rerun(source.id, by);
      assert.equal(copy.parentId, null);
      assert.equal(copy.baseRef, 'develop');
    });

    it('takes the default branch for a target, not for the job that made it', async () => {
      const { projects } = t.services;
      const [project] = await projects.list();
      const old = await enqueue('old', { mode: 'rw', baseRef: 'main' });
      await finish(old);
      await t.store.run("UPDATE jobs SET branch='develop' WHERE id=?", [
        old.id,
      ]);
      await projects.update(project.id, { defaultBranch: 'develop' });
      const made = await enqueue('made', { mode: 'rw', baseRef: 'develop' });
      assert.equal(made.parentId, null);
      assert.equal(made.baseRef, 'develop');
    });

    for (const [name, ref] of [
      ['commit', 'd'.repeat(40)],
      ['tag', 'refs/tags/v1'],
      ['job branch', 'refs/heads/vespiary/j_0123456789abcdefghijkl'],
    ]) {
      for (const origin of ['parent', 'followUpOf', 'parentId']) {
        it(`asks for the target of work on a ${name} (${origin})`, async () => {
          const source = await enqueue('source', {
            mode: 'rw',
            baseRef: ref,
          });
          const link = { mode: 'rw', [origin]: source.id };
          await assert.rejects(enqueue('part', link), {
            code: 'E_INVALID',
            message: /for is not known.*base/i,
          });
          const named = await enqueue('part', { ...link, baseRef: 'next' });
          assert.equal(named.baseRef, 'next');
          // Work that changes nothing reads what its source read.
          const reads = await enqueue('part', { ...link, mode: 'ro' });
          assert.equal(reads.baseRef, ref);
        });
      }
    }

    it('starts the work of a worker where its own job started', async () => {
      const baseRef = 'd'.repeat(40);
      const source = await enqueue('source', { mode: 'rw', baseRef });
      for (const origin of ['parent', 'followUpOf']) {
        const made = await t.services.queue.enqueue(
          {
            project: source.projectId,
            title: 'part',
            prompt: 'do part',
            mode: 'rw',
            [origin]: source.id,
          },
          { by: `job:${source.id}` }
        );
        assert.equal(made.baseRef, baseRef);
      }
    });
  });

  describe('after the source is removed from the history', () => {
    beforeEach(async () => {
      const [project] = await t.services.projects.list();
      await t.services.projects.update(project.id, { defaultBranch: 'main' });
    });

    for (const [name, make] of /** @type {const} */ ([
      [
        'sub-job',
        (/** @type {Job} */ source, /** @type {Fields} */ extra) =>
          enqueue('made', { mode: 'rw', parent: source.id, ...extra }),
      ],
      [
        'child of waiting work',
        (/** @type {Job} */ source, /** @type {Fields} */ extra) =>
          enqueue('made', { mode: 'rw', parentId: source.id, ...extra }),
      ],
    ])) {
      for (const branch of ['main', 'next']) {
        it(`still knows the branch of a ${name} for ${branch}`, async () => {
          const source = await enqueue('source', {
            mode: 'rw',
            baseRef: branch,
          });
          const made = await make(source, {});
          await t.services.queue.cancel(made.id, by);
          await finish(source);
          await t.services.jobs.remove({ ids: [source.id] }, by);
          const known = await queuedFor(made);
          assert.equal(known, branch);
        });
      }

      it(`keeps a person for another branch of a ${name}`, async () => {
        const source = await enqueue('source', {
          mode: 'rw',
          baseRef: 'next',
        });
        const made = await make(source, { baseRef: 'other' });
        await t.services.queue.cancel(made.id, by);
        await finish(source);
        const before = await queuedFor(made);
        assert.equal(before, undefined);
        await t.services.jobs.remove({ ids: [source.id] }, by);
        const known = await queuedFor(made);
        assert.equal(known, undefined);
      });
    }

    it('keeps a person for another branch of a follow-up', async () => {
      const source = await enqueue('source', { mode: 'rw', baseRef: 'next' });
      const made = await enqueue('made', {
        mode: 'rw',
        baseRef: 'other',
        followUpOf: source.id,
      });
      const known = await queuedFor(made);
      assert.equal(known, undefined);
    });

    it('still knows the branch of a copy', async () => {
      const source = await enqueue('source', { mode: 'rw', baseRef: 'next' });
      const done = await finish(source);
      const copy = await again(done);
      await t.services.jobs.remove({ ids: [source.id] }, by);
      const known = await queuedFor(copy);
      assert.equal(known, 'next');
    });

    it('still knows the branch of a sub-job of a removed sub-job', async () => {
      const source = await enqueue('source', { mode: 'rw', baseRef: 'next' });
      const part = await enqueue('part', { mode: 'rw', parent: source.id });
      const piece = await enqueue('piece', { mode: 'rw', parent: part.id });
      for (const { id } of [source, part, piece]) {
        await t.services.queue.cancel(id, by);
      }
      await t.services.jobs.remove({ ids: [source.id, part.id] }, by);
      const known = await queuedFor(piece);
      assert.equal(known, 'next');
    });

    it('forgets what it recorded together with the job', async () => {
      const source = await enqueue('source', { mode: 'rw', baseRef: 'next' });
      const part = await enqueue('part', { mode: 'rw', parent: source.id });
      for (const { id } of [source, part]) {
        await t.services.queue.cancel(id, by);
      }
      const recorded = async () => {
        const row = await t.store.get(
          "SELECT COUNT(*) AS n FROM kv WHERE namespace='job.source-bases'"
        );
        return Number(row?.n);
      };
      const before = await recorded();
      assert.equal(before, 1);
      await t.services.jobs.remove({ ids: [source.id, part.id] }, by);
      const after = await recorded();
      assert.equal(after, 0);
    });

    it('asks a person about a job with no record of its source', async () => {
      const source = await enqueue('source', { mode: 'rw', baseRef: 'next' });
      const part = await enqueue('part', { mode: 'rw', parent: source.id });
      for (const { id } of [source, part]) {
        await t.services.queue.cancel(id, by);
      }
      // As an earlier version queued it.
      await t.store.run("DELETE FROM kv WHERE namespace='job.source-bases'");
      await t.services.jobs.remove({ ids: [source.id] }, by);
      const known = await queuedFor(part);
      assert.equal(known, undefined);
    });
  });

  describe('the branch a node reports for its checkout', () => {
    for (const [asked, reported, expected] of /** @type {const} */ ([
      ['next', 'main', 'next'],
      ['refs/heads/next', 'next', 'next'],
      ['origin/next', 'next', 'next'],
      ['origin/next', 'origin/next', 'origin/next'],
      ['origin/next', 'main', undefined],
      ['d'.repeat(40), 'main', undefined],
    ])) {
      it(`does not choose the target (${asked}, ${reported})`, async () => {
        const { projects } = t.services;
        const [project] = await projects.list();
        await projects.update(project.id, { defaultBranch: 'main' });
        const source = await enqueue('source', { mode: 'rw', baseRef: asked });
        await finish(source, { checkedOutBase: reported });
        const after = await projects.get(source.projectId);
        const bases = await workBases({ store: t.store }, after, [source.id]);
        assert.equal(bases.get(source.id), expected);
      });
    }
  });

  describe('sources that name their target', () => {
    for (const origin of ['parent', 'followUpOf', 'parentId']) {
      for (const link of ['followUpOf', 'parentId']) {
        it(`does not need the job before the source (${link}, ${origin})`, async () => {
          const first = await enqueue('first', {
            mode: 'rw',
            baseRef: 'next',
          });
          await finish(first);
          const source = await enqueue('source', {
            mode: 'rw',
            [link]: first.id,
          });
          await finish(source, { baseCommit: commit });
          await t.services.jobs.remove({ ids: [first.id] }, by);
          const made = await enqueue('made', {
            mode: 'rw',
            [origin]: source.id,
          });
          assert.equal(made.baseRef, 'next');
        });

        it(`keeps a base that differs from the job before (${link}, ${origin})`, async () => {
          const first = await enqueue('first', {
            mode: 'rw',
            baseRef: 'next',
          });
          await finish(first);
          const source = await enqueue('source', {
            mode: 'rw',
            baseRef: 'other',
            [link]: first.id,
          });
          const made = await enqueue('made', {
            mode: 'rw',
            [origin]: source.id,
          });
          assert.equal(made.baseRef, 'other');
        });
      }
    }

    describe('on a branch that an earlier job for main made', () => {
      const target = 'refs/heads/0.3.0';
      beforeEach(async () => {
        const old = await enqueue('old', { mode: 'rw', baseRef: 'main' });
        await finish(old);
        await t.store.run("UPDATE jobs SET branch='0.3.0' WHERE id=?", [
          old.id,
        ]);
      });

      for (const origin of ['parent', 'followUpOf', 'parentId']) {
        it(`stays there (${origin})`, async () => {
          const waiting = await enqueue('waiting', {
            mode: 'rw',
            baseRef: target,
          });
          const made = await enqueue('made', {
            mode: 'rw',
            [origin]: waiting.id,
          });
          assert.equal(made.baseRef, target);
          const reads = await enqueue('reads', {
            mode: 'ro',
            baseRef: '0.3.0',
          });
          const other = await enqueue('other', {
            mode: 'rw',
            [origin]: reads.id,
          });
          assert.equal(other.baseRef, '0.3.0');
        });

        it(`stays there after a run on the old commit (${origin})`, async () => {
          const source = await enqueue('source', {
            mode: 'rw',
            baseRef: target,
          });
          await finish(source, {
            baseCommit: commit,
            checkedOutBase: '0.3.0',
            commit: 'c'.repeat(40),
          });
          const made = await enqueue('made', {
            mode: 'rw',
            [origin]: source.id,
          });
          assert.equal(made.baseRef, target);
        });
      }

      it('stays there when run again', async () => {
        const source = await enqueue('source', {
          mode: 'rw',
          baseRef: target,
        });
        const done = await finish(source, {
          baseCommit: commit,
          checkedOutBase: '0.3.0',
          commit: 'c'.repeat(40),
        });
        const copy = await again(done);
        assert.equal(copy.baseRef, target);
      });

      for (const origin of ['parent', 'followUpOf']) {
        it(`can be named next to the source (${origin})`, async () => {
          const source = await enqueue('source', { baseRef: 'next' });
          const made = await enqueue('made', {
            mode: 'rw',
            baseRef: '0.3.0',
            [origin]: source.id,
          });
          assert.equal(made.baseRef, '0.3.0');
          assert.equal(made.parentId, null);
        });
      }
    });
  });
}
