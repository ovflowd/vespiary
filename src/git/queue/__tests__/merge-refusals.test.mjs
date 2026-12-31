import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MERGE_ROUTES } from '#api/routes/merge-queue.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import { tick } from '../processor.mjs';
import { readLane, saveLane } from '../state.mjs';
import { enrollment } from './merge-helpers.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Job, Project } from '../../../services/models.d.ts' */
/** @import { QueueEvidence } from './types.d.ts' */

/** @param {ModuleContext} ctx - Daemon
 * @returns {Promise<any[]>} The queues as owners read them */
const shown = async ctx => {
  const list = /** @type {any} */ (MERGE_ROUTES[0]).handler;
  return list(ctx, { auth: { role: 'admin' } });
};

/** Reviews one piece of work in any order. Its queue starts out manual.
 * @param {TestServices} t - Services
 * @returns {Promise<{ ctx: ModuleContext; p: Project; work: Job; head: string; input: { project: string; title: string; prompt: string; }; actor: { by: string; }; manual: () => Promise<Job>; finish: (resultSummary: string, metadata: QueueEvidence) => Promise<Job>; act: (action: string, id?: string) => Promise<void | { tip: string; outcome: string; explanation: string; }>; start: (parentId?: string) => Promise<Job>; verdict: (approved: boolean, id?: string) => Promise<Job>; approve: (id?: string) => Promise<Job>; reject: (id?: string) => Promise<Job>; round: () => Promise<string>; edit: (change: (entries: any[]) => void) => Promise<void>; notes: () => Promise<any[]>; }>} The queue context, project, work and its head.
 */
async function reviewing(t) {
  const lab = await enrollment(t, false);
  const { ctx, p, work, head, input, actor, finish } = lab;
  const { queue } = t.services;
  const next = 'b'.repeat(40);
  /** @param {string} action - Owner's command
   * @param {string} [id] - Job or project
   * @returns {Promise<void | { tip: string; outcome: string; explanation: string; }>} The outcome of the command.
   */
  const act = (action, id = work.id) =>
    control(ctx, /** @type {any} */ ({ action, id }), 'owner', true);
  /**
   * @param {string} [parentId] - Round
   * @returns {Promise<Job>} The started job.
   */
  const start = (parentId = work.id) =>
    queue.enqueue({ ...input, kind: 'review', parentId }, actor);
  /** @param {boolean} approved - Verdict of the running review
   * @param {string} [id] - Its round
   * @returns {Promise<Job>} The job after the verdict.
   */
  const verdict = (approved, id = work.id) =>
    finish(approved ? 'APPROVED' : 'CHANGES REQUESTED\nBLOCKER: Broken', {
      baseCommit: id === work.id ? head : next,
    });
  /**
   * @param {string} [id] - Round
   * @returns {Promise<Job>} The job after approval.
   */
  const approve = async (id = work.id) => {
    await start(id);
    return verdict(true, id);
  };
  /**
   * @param {string} [id] - Round
   * @returns {Promise<Job>} The job after the answer.
   */
  const reject = async (id = work.id) => {
    await start(id);
    return verdict(false, id);
  };
  /** @returns {Promise<string>} A second round */
  const round = async () => {
    const fix = await queue.enqueue(
      { ...input, parentId: work.id, branch: `vespiary/${work.id}-r1` },
      actor
    );
    await finish('Done', { commit: next, pushed: true });
    return fix.id;
  };
  /** @param {(entries:any[])=>void} change - Edit of the stored queue */
  const edit = async change => {
    const old = await readLane(ctx, p);
    const lane = structuredClone(old);
    change(lane.entries);
    await saveLane(ctx, old, lane);
  };
  const notes = async () => {
    const queues = await shown(ctx);
    return queues.flatMap(q =>
      q.refused.map((/** @type {any} */ r) => [r.id, r.reason])
    );
  };
  await act('manual', p.id);
  return { ...lab, act, start, verdict, approve, reject, round, edit, notes };
}

const off = 'Enable automatic enrollment for this merge queue';

/** What owners read after one more pass.
 * @type {Record<string,(lab:Awaited<ReturnType<typeof reviewing>>,t:TestServices)=>Promise<string[][]>>} */
const refusals = {
  'manual queue': async ({ work, approve }) => {
    await approve();
    return [[work.id, off]];
  },
  superseded: async ({ p, work, input, actor, act, approve }, t) => {
    await act('automatic', p.id);
    await approve();
    await t.services.queue.enqueue(
      { ...input, parentId: work.id, branch: `vespiary/${work.id}-r1` },
      actor
    );
    return [[work.id, 'Superseded by another fix round']];
  },
  'newer review pending': async ({ p, work, act, approve, start }) => {
    await act('automatic', p.id);
    await approve();
    await start();
    return [[work.id, 'Latest review must approve this exact head']];
  },
  'newer review crashed': async ({ work, approve, start }, t) => {
    await approve();
    await start();
    const lease = await t.services.queue.lease({ nodeId: 'node' });
    assert.ok(lease);
    await t.services.queue.fail(lease.id, lease.leaseToken, {
      error: 'crash',
      retryable: false,
    });
    return [[work.id, off]];
  },
  'reviewed for another project since': async (lab, t) => {
    await lab.approve();
    const other = await t.services.projects.create({
      name: 'other',
      sourceKind: 'git',
      source: 'https://example.org/other.git',
    });
    const { input, work, actor } = lab;
    await t.services.queue.enqueue(
      { ...input, project: other.id, kind: 'review', parentId: work.id },
      actor
    );
    await lab.verdict(false);
    return [[work.id, off]];
  },
  'approved again while waiting': async ({ work, act, approve }) => {
    await approve();
    await act('add');
    await approve();
    return [[work.id, off]];
  },
  'first round reviewed again after the second': async lab => {
    await lab.approve();
    await tick(lab.ctx);
    const fix = await lab.round();
    await lab.approve(fix);
    await tick(lab.ctx);
    await lab.approve();
    return [[fix, off]];
  },
  'queued by hand, then removed': async ({ ctx, act, approve }) => {
    await approve();
    await act('add');
    await tick(ctx);
    await act('remove');
    return [];
  },
  'landed, then approved again': async ({ act, approve, edit }) => {
    await approve();
    await act('add');
    await edit(([entry]) => {
      entry.state = 'landed';
    });
    await approve();
    return [];
  },
  'retired after its request came back': async lab => {
    await lab.act('automatic', lab.p.id);
    await lab.approve();
    await lab.act('add');
    await lab.edit(([entry]) => {
      entry.state = 'retired';
    });
    return [];
  },
  'second round queued from the first': async lab => {
    await lab.approve();
    await tick(lab.ctx);
    const fix = await lab.round();
    await lab.approve(fix);
    await lab.act('add');
    await lab.approve();
    await tick(lab.ctx);
    await lab.act('remove', fix);
    return [];
  },
  'rejected before the pass': async ({ approve, reject }) => {
    await approve();
    await reject();
    return [];
  },
  'rejected after the pass': async ({ ctx, approve, reject }) => {
    await approve();
    await tick(ctx);
    await reject();
    return [];
  },
  'third review running': async ({ approve, reject, start }) => {
    await approve();
    await reject();
    await start();
    return [];
  },
  'second round rejected': async ({ approve, reject, round }) => {
    await approve();
    const fix = await round();
    await reject(fix);
    return [];
  },
  'rejected by an older review that ran again': async (lab, t) => {
    const { queue } = t.services;
    const first = await lab.start();
    const lease = await queue.lease({ nodeId: 'node' });
    assert.ok(lease);
    await queue.fail(first.id, lease.leaseToken, {
      error: 'failed',
      retryable: false,
    });
    await lab.approve();
    await queue.retry(first.id, lab.actor);
    await lab.verdict(false);
    return [];
  },
  'merged on the host': async ({ work, approve }, t) => {
    await approve();
    await t.services.jobs.recordPullState(work.id, 1, { state: 'merged' });
    return [];
  },
  ...Object.fromEntries(
    ['landed', 'failed', 'waiting'].map(state => [
      `first round ${state}`,
      async lab => {
        await lab.approve();
        await lab.act('add');
        await lab.edit(entries => {
          entries[0].state = state;
          // It keeps the pass from retiring the first round.
          entries.push({ ...entries[0], id: 'j_x', state: 'unknown: verify' });
        });
        const fix = await lab.round();
        await lab.approve(fix);
        return [[fix, off]];
      },
    ])
  ),
  ...Object.fromEntries(
    [
      ['retired', 'Queue dependencies first'],
      ['removed', 'Already queued'],
    ].map(([state, reason]) => [
      `earlier approval ${state}`,
      async lab => {
        await lab.act('automatic', lab.p.id);
        await lab.approve();
        await lab.edit(entries =>
          entries.push({
            id: lab.work.id,
            head: lab.head,
            review: 'older',
            reviewedAt: 1,
            priority: 0,
            depends: ['j_gone'],
            state,
          })
        );
        return [[lab.work.id, reason]];
      },
    ])
  ),
};

for (const driver of DRIVERS) {
  for (const [name, prepare] of Object.entries(refusals)) {
    it(`tells owners why approved work is not queued: ${name} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const lab = await reviewing(t);
      const expected = await prepare(lab, t);
      await tick(lab.ctx);
      const pending = await t.services.kv.keys('merge.reviews');
      assert.deepEqual(pending, []);
      const read = await lab.notes();
      assert.deepEqual(read, expected);
    });
  }

  for (const passes of [0, 1]) {
    it(`hides a refusal once a review after the loop requests changes (${passes} passes before, ${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { ctx, p, head, manual, finish } = await enrollment(t);
      const { reviews } = t.services;
      await control(ctx, { action: 'manual', id: p.id }, 'owner', true);
      await reviews.tick();
      await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
      await reviews.tick();
      if (passes) {
        await tick(ctx);
        const [queue] = await shown(ctx);
        assert.equal(queue.refused.length, 1);
      }
      await manual();
      await finish(`BLOCKER: Broken\nVERDICT: CHANGES REQUESTED ${head}`, {
        baseCommit: head,
      });
      await tick(ctx);
      const [queue] = await shown(ctx);
      assert.deepEqual(queue.refused, []);
    });
  }

  it(`drops a request whose review belongs to another project (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { ctx, p, work, input, actor, act, approve, verdict, notes } =
      await reviewing(t);
    const { kv, projects, queue } = t.services;
    await act('automatic', p.id);
    for (const enabled of [false, true]) {
      const other = await projects.create({
        name: `other-${enabled}`,
        sourceKind: 'git',
        source: 'https://example.org/other.git',
        defaultBranch: 'main',
        pushBranches: true,
        providerOverrides: { mergeQueue: { enabled } },
      });
      await queue.enqueue(
        { ...input, project: other.id, kind: 'review', parentId: work.id },
        actor
      );
      await verdict(true);
      await tick(ctx);
      const pending = await kv.keys('merge.reviews');
      assert.deepEqual(pending, []);
      const read = await notes();
      assert.deepEqual(read, []);
    }
    const review = await approve();
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(
      lane.entries.map(entry => entry.review),
      [review.id]
    );
  });

  it(`goes on when a refusal cannot be read or written (${driver})`, async test => {
    await using t = await createTestServices({ driver });
    const { ctx, act, approve, reject } = await reviewing(t);
    const warn = test.mock.fn();
    ctx.log = /** @type {any} */ ({ warn });
    const { kv } = t.services;
    await approve();
    await tick(ctx);
    await t.store.run(
      "UPDATE kv SET value='{' WHERE namespace='merge.refused'"
    );
    await shown(ctx);
    assert.equal(warn.mock.callCount(), 1);
    await reject();
    const review = await approve();
    for (const name of /** @type {const} */ (['set', 'prune'])) {
      const real = /** @type {any} */ (kv[name]);
      test.mock.method(
        kv,
        name,
        /**
         * @param {[string, ...any]} args - Namespace first
         * @returns {Promise<any>} What the wrapped call returns.
         */
        async (...args) => {
          assert.notEqual(args[0], 'merge.refused', name);
          return real(...args);
        }
      );
    }
    await tick(ctx);
    assert.equal(warn.mock.callCount(), 3);
    const pending = await kv.keys('merge.reviews');
    assert.deepEqual(pending, []);
    await act('add');
    const [queue] = await shown(ctx);
    assert.equal(queue.entries[0].review, review.id);
    assert.deepEqual(queue.refused, []);
  });
}

it('tells open pages about a refusal, and about nothing on a pass without one', async () => {
  await using t = await createTestServices();
  const { ctx, approve, notes } = await reviewing(t);
  await approve();
  const updates = t.eventsOf('merge.updated').length;
  await tick(ctx);
  assert.equal(t.eventsOf('merge.updated').length, updates + 1);
  const shownNow = await notes();
  assert.equal(shownNow.length, 1);
  await tick(ctx);
  assert.equal(t.eventsOf('merge.updated').length, updates + 1);
});

it('keeps no refusal of a project without a queue, and forgets old ones', async () => {
  await using t = await createTestServices();
  const { ctx, p, approve } = await reviewing(t);
  const { kv, projects } = t.services;
  await approve();
  await tick(ctx);
  const kept = await kv.keys('merge.refused');
  assert.equal(kept.length, 1);
  t.clock.advance(31 * 86400000);
  await projects.update(p.id, { providerOverrides: {} });
  await approve();
  await tick(ctx);
  const left = await kv.keys('merge.refused');
  assert.deepEqual(left, []);
});
