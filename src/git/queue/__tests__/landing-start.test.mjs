// A review reads from where the work left the target. Where it starts above
// that, on commits the target lacks, only a part of what was read would land.

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { asDaemonReview } from '#test/daemon-review.mjs';
import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { digest } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import { readLane, saveLane } from '../state.mjs';
import { main } from './landing-rights-lab.mjs';
import { targetOf } from './merge-repo.mjs';
import { allow, asked, entryOf } from './orchestrator-approval-lab.mjs';
import { completeQueuedJob } from './queue-fixture.mjs';
import { entriesOf, filesAt, lab, settle } from './queue-lab.mjs';
import {
  failed,
  policy as repairPolicy,
  repairs,
  script,
} from './repair-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry } from '../types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */
/** @typedef {{id:string,head:string}} Item */

const GUARDED = { 'pay.js': 'may(); send();\n', 'send.js': 'send\n' };

/** A target, and a lower commit that moves a check into `send`.
 * @param {TestServices} t - Scratch home
 * @param {object} [policy] - Queue settings
 * @returns {Promise<Lab & {start:string}>} The queue, on the lower branch */
async function moved(t, policy = {}) {
  const repo = await lab(t, { checks: [['npm', 'test']], ...policy });
  await repo.commit('start', GUARDED);
  await repo.publish('HEAD');
  const start = await targetOf(t.paths.home, repo.run);
  return { ...repo, start };
}

/** @param {Lab} repo - Queue
 * @returns {Promise<string>} Work that adds the check to `send` */
const adds = repo => repo.commit('send checks', { 'send.js': 'may(); send\n' });

/** @param {Lab} repo - Queue
 * @returns {Promise<string>} Work that drops the check `send` has by now */
const drops = repo => repo.commit('pay does not check', { 'pay.js': 'send\n' });

/** Review work and leave it out of the queue.
 * @param {Lab} repo - Queue
 * @param {Item} item - Finished work
 * @param {string} [verdict] - Outcome */
async function judged(repo, { id, head }, verdict = 'APPROVED') {
  const { queue, source, p, t } = repo;
  const queued = await queue.enqueue(
    {
      project: p.id,
      title: 'review',
      prompt: 'review',
      kind: 'review',
      parentId: id,
      mode: 'ro',
    },
    { by: 'person:operator' }
  );
  await asDaemonReview(t.store, queued.id);
  const finish = completeQueuedJob(queue, source, { markRunning: true });
  await finish(verdict, { baseCommit: head, mergeSource: digest(source) });
}

/** @param {Lab} repo - Queue
 * @param {string} id - Queue entry
 * @returns {Promise<Entry>} It, once it landed or a
 * person is asked about it */
async function decided(repo, id) {
  await settle(repo, async () => {
    const { state, decisionRef } = await entryOf(repo, id);
    return (
      state === 'landed' || (state === 'needs decision' && Boolean(decisionRef))
    );
  });
  return entryOf(repo, id);
}

/** @param {Lab} repo - Queue
 * @param {string} id - Entry that must wait
 * @param {string} below - Commit its review started at
 * @returns {Promise<void>} Once a person is asked and nothing landed */
async function held(repo, id, below) {
  const tip = await main(repo);
  const entry = await decided(repo, id);

  assert.equal(entry.state, 'needs decision', entry.reason ?? entry.state);
  assert.ok(entry.reason?.includes(below.slice(0, 12)), entry.reason);
  const now = await main(repo);
  assert.equal(now, tip);
}

/** @param {Lab} repo - Queue
 * @param {string} id - Entry that a person approves
 * @returns {Promise<void>} Once it landed */
async function approvedByPerson(repo, id) {
  const { base: expected, candidate } = await entryOf(repo, id);
  const input = { action: /** @type {const} */ ('approve'), id };
  await control(
    repo.ctx,
    { ...input, expected, candidate },
    'person:operator',
    true
  );
  const entry = await decided(repo, id);
  assert.equal(entry.state, 'landed', entry.reason ?? entry.state);
}

for (const linked of [true, false]) {
  for (const approvalMode of ['standing', 'automatic']) {
    it(`holds a continuation of unapproved work, ${linked ? 'named as its parent' : 'named by its start alone'} (${approvalMode})`, async () => {
      await using t = await createTestServices();
      const repo = await moved(t, { approvalMode });
      await adds(repo);
      const first = await repo.submit(repo.start);
      await drops(repo);
      const second = await repo.submit(
        first.head,
        linked ? first.id : undefined
      );
      await repo.review(second);

      await held(repo, second.id, first.head);

      const context = await asked(repo, second.id);
      assert.ok(context.includes(first.head.slice(0, 12)), context);
      // The person who read that may still land it.
      await approvedByPerson(repo, second.id);
    });
  }
}

it('holds work for which a satellite names a start above the target', async () => {
  await using t = await createTestServices();
  const repo = await moved(t);
  const lower = await adds(repo);
  await drops(repo);
  const item = await repo.submit(lower);
  const { metadata } = await repo.jobs.get(item.id);
  await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify({ ...metadata, ranOn: ['n_satellite'] }),
    item.id,
  ]);
  await repo.review(item);

  await held(repo, item.id, lower);
});

it('holds it where the orchestrator approves', async () => {
  await using t = await createTestServices();
  const repo = await moved(t, { approvalMode: 'per-entry' });
  await allow(repo);
  repo.hooks.queuedBy = 'person:operator';
  await adds(repo);
  const first = await repo.submit(repo.start);
  await drops(repo);
  const second = await repo.submit(first.head, first.id);
  repo.hooks.queuedBy = undefined;
  await repo.review(second);
  const tip = await main(repo);

  const context = await asked(repo, second.id);

  assert.ok(context.includes(first.head.slice(0, 12)), context);
  assert.match(context, /no approved work reaches/);
  const now = await main(repo);
  assert.equal(now, tip);
});

it('holds it in a batch and lands the rest of the batch', async () => {
  await using t = await createTestServices();
  const repo = await moved(t, { batchSize: 2, batchWaitSeconds: 0 });
  await repo.work('switch', '-qC', 'other', repo.start);
  await repo.commit('other', { other: 'other\n' });
  const other = await repo.submit(repo.start);
  await repo.work('switch', '-qC', 'lower', repo.start);
  await adds(repo);
  const first = await repo.submit(repo.start);
  await drops(repo);
  const second = await repo.submit(first.head, first.id);
  await repo.review(other);
  await repo.review(second);

  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    const waiting = entries.get(second.id);
    return (
      entries.get(other.id)?.state === 'landed' &&
      waiting?.state === 'needs decision' &&
      Boolean(waiting.decisionRef)
    );
  });

  const entry = await entryOf(repo, second.id);
  assert.equal(entry.state, 'needs decision', entry.reason ?? entry.state);
  const pay = await repo.run('show', 'main:pay.js');
  assert.equal(pay, GUARDED['pay.js'].trim());
});

it('holds work that takes in an approved round above unapproved work', async () => {
  await using t = await createTestServices();
  const repo = await moved(t);
  await adds(repo);
  const first = await repo.submit(repo.start);
  await drops(repo);
  const second = await repo.submit(first.head, first.id);
  await repo.review(second);
  await repo.commit('note', { note: 'note\n' });
  const third = await repo.submit(second.head, second.id);
  await repo.review(third);

  await held(repo, third.id, first.head);

  const entry = await entryOf(repo, third.id);
  assert.equal(entry.reviewedBase, first.head);
});

it('holds the check repair of held work', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, repairPolicy);
  script(repo);
  await repo.commit('start', GUARDED);
  await repo.publish('HEAD');
  const start = await targetOf(t.paths.home, repo.run);
  await adds(repo);
  const first = await repo.submit(start);
  // The checks of the lab fail on a candidate that holds this file.
  await repo.commit('bad', { bad: 'bad\n' });
  const second = await repo.submit(first.head, first.id);
  await repo.review(second);
  const tip = await main(repo);

  await settle(repo, async () => {
    const [queued] = await repairs(repo);
    const entries = await entriesOf(repo);
    return Boolean(queued && entries.get(queued.id)?.decisionRef);
  });

  const [repair] = await repairs(repo);
  const entry = await entryOf(repo, repair.id);
  assert.equal(entry.state, 'needs decision', entry.reason ?? entry.state);
  assert.ok(entry.reason?.includes(first.head.slice(0, 12)), entry.reason);
  // A repair starts on the target, so the request takes the start from the
  // work it repairs.
  const context = await asked(repo, repair.id);
  assert.ok(context.includes(first.head.slice(0, 12)), context);
  const now = await main(repo);
  assert.equal(now, tip);
});

it('looks below an approved job for unapproved work', async () => {
  await using t = await createTestServices();
  const repo = await moved(t);
  await adds(repo);
  const first = await repo.submit(repo.start);
  await drops(repo);
  const second = await repo.submit(first.head, first.id);
  await judged(repo, second);
  await repo.commit('note', { note: 'note\n' });
  const third = await repo.submit(second.head, second.id);
  await repo.review(third);

  await held(repo, third.id, first.head);
});

/** @param {Lab} repo - Queue
 * @param {string} id - Entry
 * @param {string} state - What it ends up as
 * @returns {Promise<void>} Once it does */
const reaches = (repo, id, state) =>
  settle(repo, async () => {
    const entry = await entryOf(repo, id);
    return entry.state === state;
  });

/** Ways for the queue to hold approved lower work that the target lacks. */
const GIVEN_UP = {
  /** @param {Lab} repo - Queue
   * @param {Item} lower - Approved work */
  async 'failed its checks'(repo, lower) {
    repo.hooks.check = async ref => {
      const files = await filesAt(repo, ref);
      return files.includes('bad') ? failed : 'ok';
    };
    await repo.review(lower);
    await reaches(repo, lower.id, 'failed');
  },
  /** @param {Lab} repo - Queue
   * @param {Item} lower - Approved work */
  async 'was removed'(repo, lower) {
    await repo.review(lower);
    const input = { action: /** @type {const} */ ('remove'), id: lower.id };
    await control(repo.ctx, input, 'person:operator', true);
  },
  /** @param {Lab & {start:string}} repo - Queue
   * @param {Item} lower - Approved work */
  async 'landed and was reverted'(repo, lower) {
    // The target moves on, so the queue lands a rebuilt commit.
    await repo.work('switch', '-qC', 'moved', repo.start);
    await repo.commit('later', { later: 'later\n' });
    await repo.publish('HEAD');
    await repo.review(lower);
    await reaches(repo, lower.id, 'landed');
    await repo.work('fetch', '-q', 'origin');
    await repo.work('switch', '-qC', 'revert', 'origin/main');
    await repo.commit('revert', { 'send.js': GUARDED['send.js'] });
    await repo.publish('HEAD');
  },
};

for (const [fate, giveUp] of Object.entries(GIVEN_UP)) {
  it(`holds work above approved work that ${fate}`, async () => {
    await using t = await createTestServices();
    const repo = await moved(t);
    // The checks of the first case fail on the file "bad".
    await repo.commit('send checks', {
      'send.js': 'may(); send\n',
      bad: 'bad\n',
    });
    const first = await repo.submit(repo.start);
    await giveUp(repo, first);
    await repo.work('switch', '-qC', 'upper', first.head);
    await drops(repo);
    const second = await repo.submit(first.head);
    await repo.review(second);

    await held(repo, second.id, first.head);

    const entry = await entryOf(repo, second.id);
    assert.match(String(entry.reason), /is in the queue and still missing/);
  });
}

it('holds work that the queue takes up before the approved work below', async () => {
  await using t = await createTestServices();
  const repo = await moved(t);
  await adds(repo);
  const first = await repo.submit(repo.start);
  await drops(repo);
  const second = await repo.submit(first.head);
  await repo.review(second);
  await repo.review(first);

  await held(repo, second.id, first.head);
});

it('does not take a run that added nothing as approval of where it started', async () => {
  await using t = await createTestServices();
  const repo = await moved(t);
  const lower = await adds(repo);
  const idle = await repo.submit(lower);
  await judged(repo, idle);
  await drops(repo);
  const item = await repo.submit(lower);
  await repo.review(item);

  await held(repo, item.id, lower);
});

it('holds it once a later review turned the lower work down', async () => {
  await using t = await createTestServices();
  const repo = await moved(t);
  await adds(repo);
  const first = await repo.submit(repo.start);
  await judged(repo, first);
  await judged(repo, first, 'CHANGES REQUESTED');
  await drops(repo);
  const second = await repo.submit(first.head, first.id);
  await repo.review(second);

  await held(repo, second.id, first.head);
});

it('lands a continuation of work that has its own approval', async () => {
  await using t = await createTestServices();
  const repo = await moved(t);
  await adds(repo);
  const first = await repo.submit(repo.start);
  await judged(repo, first);
  await drops(repo);
  const second = await repo.submit(first.head, first.id);
  await repo.review(second);

  const entry = await decided(repo, second.id);

  assert.equal(entry.state, 'landed', entry.reason ?? entry.state);
});

it('asks a person about a candidate whose start nobody compared', async () => {
  await using t = await createTestServices();
  const repo = await moved(t);
  await drops(repo);
  const item = await repo.submit(repo.start);
  await repo.review(item);
  // Built, and its checks still run.
  for (let i = 0; i < 4; i++) {
    await processProject(repo.ctx, repo.p);
    await repo.serve(undefined, job => job.title.startsWith('Check '));
  }
  const built = await entryOf(repo, item.id);
  assert.equal(built.state, 'checking', built.reason ?? built.state);
  // As a release before this one stored it.
  const lane = await readLane(repo.ctx, repo.p);
  const entries = lane.entries.map(entry => ({
    ...entry,
    startCheck: undefined,
  }));
  await saveLane(repo.ctx, lane, { ...lane, entries });
  await repo.release();

  const entry = await decided(repo, item.id);

  assert.equal(entry.state, 'needs decision', entry.reason ?? entry.state);
  assert.match(String(entry.reason), /was not compared with main/);
});

for (const by of ['the queue', 'hand']) {
  it(`lands a continuation once ${by} squashed the lower work into the target`, async () => {
    await using t = await createTestServices();
    const repo = await moved(t);
    await adds(repo);
    const first = await repo.submit(repo.start);
    // The target moves on, so nothing can fast-forward to the lower commit.
    await repo.work('switch', '-qC', 'moved', repo.start);
    await repo.commit('later', { later: 'later\n' });
    if (by === 'hand') {
      await repo.commit('squashed by hand', { 'send.js': 'may(); send\n' });
    }
    await repo.publish('HEAD');
    if (by === 'the queue') {
      await repo.review(first);
      const lower = await decided(repo, first.id);
      assert.equal(lower.state, 'landed', lower.reason);
    }
    const tip = await main(repo);
    assert.notEqual(tip, first.head);
    await repo.work('switch', '-qC', 'upper', first.head);
    await drops(repo);
    const second = await repo.submit(first.head, first.id);
    await repo.review(second);

    const entry = await decided(repo, second.id);

    assert.equal(entry.state, 'landed', entry.reason ?? entry.state);
    const send = await repo.run('show', 'main:send.js');
    assert.equal(send, 'may(); send');
  });
}
