import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { toJson } from '#store/columns.mjs';
import { createUpgradedServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import { readLane } from '../state.mjs';
import {
  ADA,
  queued,
  passes,
  entry,
  main,
  open,
  approve,
  choose,
  LAND,
} from './landing-rights-lab.mjs';
import { completeQueuedJob } from './queue-fixture.mjs';
import { lab } from './queue-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Queued } from './landing-rights-lab.mjs' */

const GRANT_LOST = /gave the standing approval can no longer authorize/;

const APPROVAL_LOST = /^Whoever approved this can no longer authorize/;

/** @param {Queued} repo - Fixture
 * @param {string} why - What the history has to say once
 * @param {RegExp} text - Its words */
const toldOnce = async (repo, why, text) => {
  const { history = [] } = await entry(repo);
  assert.equal(history.filter(line => text.test(line)).length, 1, why);
};

const losses = /** @type {[string,(t:TestServices)=>Promise<unknown>][]} */ ([
  ['demoted', t => t.services.people.update('ada', { roles: ['member'] })],
  ['removed', t => t.services.people.remove('ada')],
]);

for (const driver of DRIVERS) {
  for (const approvalMode of ['standing', 'automatic']) {
    describe(`Review eligibility for ${approvalMode} (${driver})`, () => {
      for (const [label, by, prior] of /** @type {const} */ ([
        ['delegated review', 'orchestrator', false],
        ['service review', 'token:review', false],
        ['worker review', 'agent:worker', false],
        ['review history', 'person:operator', true],
      ])) {
        it(`requests a candidate decision for ${label}`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await lab(t, { approvalMode, checks: [['true']] });
          const before = await main(repo);
          await repo.commit('one', { one: 'one' });
          const item = await repo.submit(before);
          if (prior) {
            await repo.review(item, 'CHANGES REQUESTED\nBLOCKER: Broken save');
            const previous = await repo.jobs.latestReview(item.id);
            assert.equal(previous?.metadata.verdict, 'CHANGES REQUESTED');
          }
          await repo.queue.enqueue(
            {
              project: repo.p.id,
              title: 'Review',
              prompt: 'Review',
              kind: 'review',
              parentId: item.id,
            },
            { by }
          );
          await completeQueuedJob(repo.queue, repo.source)('APPROVED', {
            baseCommit: item.head,
          });
          await control(
            repo.ctx,
            { action: 'add', id: item.id },
            'owner',
            true
          );
          const work = { ...repo, ids: { one: item.id } };
          await passes(repo);
          const stopped = await entry(work);
          assert.equal(stopped.state, 'needs decision');
          assert.ok(stopped.decisionRef);
          const after = await main(repo);
          assert.equal(after, before);
          await approve(work, 'person:operator');
          await passes(repo);
          const done = await entry(work);
          assert.equal(done.state, 'landed', done.reason);
        });
      }

      for (const legacy of ['report', 'summary']) {
        it(`requires a decision after a legacy rejection from the ${legacy}`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await lab(t, { approvalMode, checks: [['true']] });
          const before = await main(repo);
          await repo.commit('one', { one: 'one' });
          const item = await repo.submit(before);
          await repo.review(item, 'CHANGES REQUESTED\nBLOCKER: Broken save');
          const prior = await repo.jobs.latestReview(item.id);
          assert.ok(prior);
          await t.store.run(
            'UPDATE jobs SET review_attempt=0, metadata=? WHERE id=?',
            [toJson({ baseCommit: item.head }), prior.id]
          );
          if (legacy === 'summary') {
            await t.store.run('DELETE FROM job_results WHERE job_id=?', [
              prior.id,
            ]);
          }
          const recovered = await repo.jobs.latestReview(item.id);
          assert.equal(recovered?.metadata.verdict, 'CHANGES REQUESTED');
          await repo.review(item);
          await passes(repo);
          const stopped = await entry({ ...repo, ids: { one: item.id } });
          assert.equal(stopped.state, 'needs decision');
          assert.ok(stopped.decisionRef);
          const after = await main(repo);
          assert.equal(after, before);
        });
      }

      for (const removal of ['single', 'bulk', 'series']) {
        it(`requires a decision after deleting a rejection (${removal})`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await lab(t, { approvalMode, checks: [['true']] });
          const before = await main(repo);
          await repo.commit('one', { one: 'one' });
          const item = await repo.submit(before);
          await repo.review(item, 'CHANGES REQUESTED\nBLOCKER: Broken save');
          const prior = await repo.jobs.latestReview(item.id);
          assert.ok(prior);
          const admin = { by: 'admin' };
          if (removal !== 'bulk') {
            const result = await repo.jobs.removeOne(prior.id, admin);
            assert.equal(result.deleted, 1);
          } else {
            const result = await repo.jobs.remove(
              { ids: [item.id, prior.id] },
              admin
            );
            assert.equal(result.deleted, 2);
          }
          let next = item;
          if (removal === 'bulk') {
            next = await repo.submit(before);
          } else if (removal === 'series') {
            await repo.commit('two', { two: 'two' });
            next = await repo.submit(item.head, item.id);
            assert.notEqual(next.head, item.head);
          }
          await repo.review(next);
          await passes(repo);
          const stopped = await entry({ ...repo, ids: { one: next.id } });
          assert.equal(stopped.state, 'needs decision');
          assert.ok(stopped.decisionRef);
          const after = await main(repo);
          assert.equal(after, before);
        });
      }

      it('checks the published head again before updating the target', async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t, ['one'], { approvalMode });
        const before = await main(repo);
        const { head } = await entry(repo);
        const finish = completeQueuedJob(repo.queue, repo.source);
        const input = { project: repo.p.id, title: 'Work', prompt: 'Work' };
        const actor = { by: ADA };
        const other = await repo.queue.enqueue(input, actor);
        await finish('Done', { commit: head, pushed: true });
        repo.hooks.authorize = async () => {
          repo.hooks.authorize = undefined;
          await repo.queue.enqueue(
            { ...input, kind: 'review', parentId: other.id },
            actor
          );
          await finish('CHANGES REQUESTED\nBLOCKER: Broken save', {
            baseCommit: head,
          });
        };
        await passes(repo);
        assert.equal(repo.hooks.authorize, undefined);
        const after = await main(repo);
        assert.equal(after, before);
        const stopped = await entry(repo);
        assert.equal(stopped.state, 'needs decision');
        assert.ok(stopped.decisionRef);
      });

      it('warns when a grant has no local checks', async () => {
        await using t = await createUpgradedServices({ driver });
        await lab(t, { approvalMode, checks: [] });
        const alert = t
          .eventsOf('alert')
          .find(e => e.data.kind === 'merge.no-local-checks');
        assert.equal(alert?.data.level, 'warn');
        assert.match(String(alert.data.text), /no local checks/);
      });
    });
  }
  describe(`The right behind a landing (${driver})`, () => {
    for (const [how, lose] of losses) {
      it(`ends the standing approval of a giver who is ${how}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t);
        const before = await main(repo);
        await lose(t);
        await passes(repo);
        const lane = await readLane(repo.ctx, repo.p);
        assert.equal(lane.grant, undefined);
        const stopped = await entry(repo);
        assert.equal(stopped.state, 'needs decision');
        await toldOnce(repo, how, GRANT_LOST);
        const asked = await open(repo);
        assert.equal(asked, 1);
        const after = await main(repo);
        assert.equal(after, before);
      });

      it(`withdraws the approval of someone who is ${how}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t, ['one'], { approvalMode: 'per-entry' });
        await passes(repo);
        await approve(repo, ADA);
        const before = await main(repo);
        await lose(t);
        await passes(repo);
        const stopped = await entry(repo);
        assert.equal(stopped.state, 'needs decision');
        assert.equal(stopped.approved, undefined);
        await toldOnce(repo, how, APPROVAL_LOST);
        const asked = await open(repo);
        assert.equal(asked, 1);
        const after = await main(repo);
        assert.equal(after, before);
      });

      for (const [when, standing] of /** @type {const} */ ([
        ['the standing approval', true],
        ['the approval', false],
      ])) {
        it(`pushes nothing if the giver of ${when} is ${how} during the last reads`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await queued(t, ['one'], {
            approvalMode: standing ? 'standing' : 'per-entry',
          });
          let lost = false;
          const drop = async () => {
            if (!lost) {
              lost = true;
              await lose(t);
            }
          };
          // A person's approval needs no checks: lose it at the last checks.
          if (!standing) {
            repo.hooks.authorize = drop;
          }
          repo.hooks.required = async () => {
            const { state } = await entry(repo);
            if (state === 'landing') {
              await drop();
            }
            return true;
          };
          if (!standing) {
            await passes(repo);
            await approve(repo, ADA);
          }
          const before = await main(repo);
          await passes(repo);
          assert.ok(lost);
          const after = await main(repo);
          assert.equal(after, before);
          const stopped = await entry(repo);
          assert.equal(stopped.state, 'needs decision');
          await toldOnce(repo, how, standing ? GRANT_LOST : APPROVAL_LOST);
          const asked = await open(repo);
          assert.equal(asked, 1);
        });
      }
    }

    it('asks again if who answered the request lost the right before the queue read it', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one'], { approvalMode: 'per-entry' });
      await passes(repo);
      const { decisionRef } = await entry(repo);
      await choose(repo, 'ada', LAND);
      await t.services.people.remove('ada');
      const before = await main(repo);
      await passes(repo);
      const asked = await entry(repo);
      assert.equal(asked.approved, undefined);
      assert.notEqual(asked.decisionRef, decisionRef);
      const requests = await open(repo);
      assert.equal(requests, 1);
      const after = await main(repo);
      assert.equal(after, before);
    });

    for (const [what, standing] of /** @type {const} */ ([
      ['standing approval', true],
      ['approval', false],
    ])) {
      it(`takes back the ${what} of someone moved out of the Owner group`, async () => {
        await using t = await createUpgradedServices({ driver });
        const approvalMode = standing ? 'standing' : 'per-entry';
        const repo = await queued(t, ['one'], { approvalMode });
        const { ctx, p } = repo;
        const { groups, people } = t.services;
        const reviewers = await groups.create({
          name: 'Reviewers',
          permissions: ['ask', 'request', 'approve', 'queue'],
        });
        const gus = await people.create({
          name: 'Gus',
          groups: [{ group: 'owner', projects: null }],
        });
        const actor = `person:${gus.id}`;
        const grant = () =>
          control(ctx, { action: 'grant', id: p.id }, actor, true);
        if (standing) {
          await grant();
        } else {
          await passes(repo);
          await approve(repo, actor);
        }
        await people.update(gus.id, {
          groups: [{ group: reviewers.id, projects: null }],
        });
        const before = await main(repo);
        await passes(repo);
        const stopped = await entry(repo);
        assert.equal(stopped.state, 'needs decision');
        assert.equal(stopped.approved, undefined);
        await toldOnce(repo, what, standing ? GRANT_LOST : APPROVAL_LOST);
        const lane = await readLane(ctx, p);
        assert.equal(lane.grant, undefined);
        const after = await main(repo);
        assert.equal(after, before);
        await assert.rejects(standing ? grant() : approve(repo, actor), {
          code: 'E_FORBIDDEN',
        });
      });
    }

    it('takes no approval of someone without the right', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      const { ctx, p } = repo;
      const member = await t.services.people.create({
        name: 'Ben',
        roles: ['member'],
      });
      for (const actor of [`person:${member.id}`, 'person:nobody', 'cli']) {
        await assert.rejects(
          control(ctx, { action: 'grant', id: p.id }, actor, true),
          { code: 'E_FORBIDDEN' }
        );
      }
      repo.hooks.required = async () => false;
      await passes(repo, 4);
      await assert.rejects(approve(repo, `person:${member.id}`), {
        code: 'E_FORBIDDEN',
      });
    });
  });
}
