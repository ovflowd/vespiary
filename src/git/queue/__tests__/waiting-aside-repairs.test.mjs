import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { approvalsOf } from '../entry-approvals.mjs';
import { processProject } from '../processor.mjs';
import { readLane } from '../state.mjs';
import { filesAt, settle, subjects } from './queue-lab.mjs';
import {
  ADA,
  BEA,
  OPERATOR,
  checks,
  queued,
  twoOwners,
  needs,
  turnDown,
} from './waiting-aside-lab.mjs';

/** @import { Entry } from '../types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { Queued } from './waiting-aside-lab.mjs' */

/** One writes a repair, and only another one may review it. */
const repairModels = ['claude', 'codex'];

/** @param {Job} job - Worker
 * @returns {boolean} Whether an agent resolves a conflict in it */
const isResolution = job => Boolean(job.metadata.hunkOnly);

/** Approve work that conflicts with the target, so an agent repairs it.
 * @param {Queued} repo - Its work, one entry
 * @returns {Promise<Entry>} It, repaired and asked about */
const repairedWork = async repo => {
  await repo.asked('one');
  await repo.move('one', 'somebody else\n');
  await repo.approve();
  for (let i = 0; i < 20; i++) {
    await processProject(repo.ctx, repo.p);
    await repo.serve(async job => {
      if (job.title.startsWith('Lightweight review')) {
        return 'APPROVED';
      }
      return job.metadata.hunkOnly
        ? JSON.stringify(['somebody else\none\n'])
        : undefined;
    });
  }
  const repaired = await repo.entry();
  assert.ok(repaired.repair, 'an agent wrote part of it');
  return repaired;
};

for (const driver of DRIVERS) {
  describe(`Work that waits for a person (${driver})`, () => {
    it('holds the branch with repaired work, so its approval counts', async () => {
      await using t = await createTestServices({ driver });
      const repo = await queued(t, ['one'], { repairModels, checks });
      await repo.asked('one');
      await repo.move('one', 'somebody else\n');
      // Approving it has it built on the target, where it conflicts.
      await repo.approve('one');
      for (let i = 0; i < 20; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve(async job => {
          if (job.title.startsWith('Lightweight review')) {
            return 'APPROVED';
          }
          return job.metadata.hunkOnly
            ? JSON.stringify(['somebody else\none\n'])
            : undefined;
        });
      }
      const repaired = await repo.entry();
      assert.ok(repaired.repair, 'an agent wrote part of it');
      assert.equal(repaired.aside, undefined);
      // More reviewed work, without moving the target.
      await repo.work('switch', '-qC', 'two', 'origin/main');
      await repo.commit('two\n\nVespiary-Job: two', { two: 'two\n' });
      const start = await repo.run('rev-parse', 'main');
      const item = await repo.submit(start);
      await repo.review(item);
      repo.ids.two = item.id;
      await repo.passes(3);
      const behind = await repo.entry('two');
      assert.equal(behind.state, 'waiting', behind.reason);

      await repo.approve('one');
      await repo.lands('one');
      const landed = await repo.entry();
      assert.equal(landed.state, 'landed', landed.reason);
    });

    it('lands nothing from aside past repaired work that holds the branch', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const repo = await queued(t, ['one'], { repairModels, checks });
      await repo.work('fetch', '-q', 'origin');
      const start = await repo.run('rev-parse', 'main');
      await repo.move('two', 'somebody else\n');
      await repo.asked('one');
      // Work from the old target, which conflicts with what arrived.
      await repo.work('switch', '-qC', 'two', start);
      await repo.commit('two\n\nVespiary-Job: two', { two: 'two\n' });
      const item = await repo.submit(start);
      await repo.review(item);
      repo.ids.two = item.id;
      for (let i = 0; i < 20; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve(async job => {
          if (job.title.startsWith('Lightweight review')) {
            return 'APPROVED';
          }
          return job.metadata.hunkOnly
            ? JSON.stringify(['somebody else\ntwo\n'])
            : undefined;
        });
      }
      await repo.approve('two', ADA);
      await repo.passes(2);
      const held = await repo.entry('two');
      assert.ok(held.repair, 'an agent wrote part of it');
      await repo.approve('one', ADA);
      await repo.approve('one', BEA);
      await repo.passes(3);
      t.clock.advance(120_000);
      await repo.passes(2);

      const before = await subjects(repo);
      assert.equal(before.at(-1), 'two');
      const still = await repo.entry('two');
      assert.equal(still.candidate, held.candidate);
      assert.equal(approvalsOf(still).length, 1);
      await repo.approve('two', BEA);
      await repo.lands('two', 'one');
    });

    for (const answer of ['parked', 'dismissed']) {
      it(`sets repaired work aside once its request is ${answer}`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await queued(t, ['one'], { repairModels, checks });
        const repaired = await repairedWork(repo);
        const { approvals } = t.services;
        const [request] = await repo.pending();
        const by = {
          by: OPERATOR,
          via: 'web',
          roles: ['owner'],
          personId: 'operator',
          principal: 'operator',
        };
        if (answer === 'parked') {
          await approvals.decide(request.id, {
            ...by,
            approve: true,
            option: 'Keep parked',
            landingChecked: true,
          });
        } else {
          await approvals.dismiss(request.id, by);
        }
        // More reviewed work, without moving the target.
        await repo.work('switch', '-qC', 'two', 'origin/main');
        await repo.commit('two\n\nVespiary-Job: two', { two: 'two\n' });
        const start = await repo.run('rev-parse', 'main');
        const item = await repo.submit(start);
        await repo.review(item);
        repo.ids.two = item.id;
        await repo.passes(4);
        const parked = await repo.entry();
        assert.equal(parked.aside, true);
        assert.equal(parked.candidate, repaired.candidate);
        await repo.asked('two');
        await repo.approve('two');
        await repo.lands('two');

        // A later approval brings it back, built on the target of that moment.
        await repo.approve('one');
        await repo.passes(3);
        const rebuilt = await repo.entry();
        assert.notEqual(rebuilt.candidate, repaired.candidate);
        assert.deepEqual(approvalsOf(rebuilt), []);
      });
    }

    it('lands repaired work that was set aside, on the same target', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      await needs(t, 1);
      const repo = await queued(t, ['one'], { repairModels, checks });
      await repairedWork(repo);
      await turnDown(t, repo, BEA);
      await repo.passes(2);
      const parked = await repo.entry();
      assert.equal(parked.aside, true);

      await repo.approve('one', BEA);
      await repo.lands('one');
    });

    it('asks again when a rewritten target drops what promoted work was built on', async () => {
      await using t = await createTestServices({ driver });
      const repo = await queued(t, ['one'], { preparationConcurrency: 2 });
      await repo.asked('one');
      await repo.approve();
      await repo.move('x');
      // Queued while the first is rebuilt, so it is built on top of it.
      await repo.work('switch', '-qC', 'two', 'origin/main');
      await repo.commit('two', { two: 'two\n' });
      const reviewedFrom = await repo.run('rev-parse', 'HEAD~1');
      const item = await repo.submit(reviewedFrom);
      await repo.review(item);
      repo.ids.two = item.id;
      /** @type {string[]} */
      const stacked = [];
      await settle(repo, async () => {
        const two = await repo.entry('two');
        if (two.stackedOn) {
          stacked.push(two.stackedOn);
        }
        return two.state === 'needs decision';
      });
      assert.ok(stacked.length, 'built on the first');
      const first = await repo.entry('one');
      assert.equal(first.state, 'landed', first.reason);
      const promoted = await repo.entry('two');
      assert.equal(promoted.under, first.candidate);

      await repo.approve('two');
      // What it was built on is gone from the branch.
      await repo.work('fetch', '-q', 'origin');
      await repo.work('switch', '-qC', 'rewritten', `${first.candidate}~1`);
      await repo.commit('rewritten', { rewritten: 'rewritten\n' });
      await repo.publish('HEAD');
      await repo.passes();

      const now = await repo.entry('two');
      assert.equal(now.state, 'needs decision', now.reason);
      assert.deepEqual(approvalsOf(now), []);
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'rewritten');
    });

    it('asks again after an agent resolved a conflict', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const repo = await queued(t, ['one'], { repairModels, checks });
      await repo.asked('one');
      await repo.approve('one', ADA);
      await repo.move('one', 'somebody else\n');
      await repo.approve('one', BEA);
      for (let i = 0; i < 20; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve(async job => {
          if (job.title.startsWith('Lightweight review')) {
            return 'APPROVED';
          }
          return job.metadata.hunkOnly
            ? JSON.stringify(['somebody else\none\n'])
            : undefined;
        });
      }
      const now = await repo.entry();
      assert.equal(now.state, 'needs decision', now.reason);
      assert.ok(now.repair, 'an agent wrote part of it');
      assert.deepEqual(approvalsOf(now), []);
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'one');
      const content = await repo.run('show', 'main:one');
      assert.equal(content, 'somebody else');
      const open = await repo.pending();
      assert.equal(open.length, 1);
      // What is approved now is that commit and no other, even once the target
      // no longer conflicts and the queue can build without an agent.
      await repo.approve('one', ADA);
      await repo.work('fetch', '-q', 'origin');
      await repo.work('switch', '-qC', 'moved', 'origin/main');
      await repo.work('rm', '-q', 'one');
      await repo.commit('revert', {});
      await repo.publish('HEAD');
      await repo.approve('one', BEA);
      // Repaired work holds the branch, so it starts over at the cost of a try.
      await repo.passes(2);
      t.clock.advance(60000);
      await repo.passes();
      const rebuilt = await repo.entry();
      assert.equal(rebuilt.state, 'needs decision', rebuilt.reason);
      assert.equal(rebuilt.repair, undefined);
      const tip = await subjects(repo);
      assert.equal(tip.at(-1), 'revert');
    });

    it('asks again although the conflict an agent worked on is gone', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const repo = await queued(t, ['one'], { repairModels, checks });
      await repo.asked('one');
      await repo.approve('one', ADA);
      await repo.move('one', 'somebody else\n');
      await repo.approve('one', BEA);
      for (let i = 0; i < 8; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve(undefined, isResolution);
      }
      const started = await repo.entry();
      assert.ok(started.repair, 'an agent is at work');
      await repo.work('fetch', '-q', 'origin');
      await repo.work('switch', '-qC', 'moved', 'origin/main');
      await repo.work('rm', '-q', 'one');
      await repo.commit('revert', {});
      await repo.publish('HEAD');
      await repo.release();
      // A target that moved under a repair costs a retry, after a pause.
      await repo.passes(2);
      t.clock.advance(60000);
      await repo.asked('one');
      const now = await repo.entry();
      assert.equal(now.repair, undefined);
      assert.deepEqual(approvalsOf(now), []);
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'revert');
    });

    it('asks again after an agent repaired a failed check', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const repo = await queued(t, ['one'], { gateRepairAttempts: 1 });
      repo.hooks.check = async ref => {
        const files = await filesAt(repo, ref);
        // It breaks only together with what arrived on the target.
        const broken =
          files.includes('x') &&
          files.includes('one') &&
          !files.includes('fix');
        return broken ? `1-${'b'.repeat(64)}` : 'ok';
      };
      repo.hooks.repair = async () => {
        await writeFile(join(repo.root, 'fix'), 'repaired\n');
      };
      await repo.asked('one');
      await repo.approve('one', ADA);
      await repo.move('x');
      await repo.approve('one', BEA);
      await repo.passes(30);
      const lane = await readLane(repo.ctx, repo.p);
      const repaired = lane.entries.find(e => e.gate);
      assert.ok(repaired, 'an agent repaired it');
      assert.deepEqual(approvalsOf(repaired), []);
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'x');
    });
  });
}
