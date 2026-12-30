import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import { waitingEntry } from '../edit-entry.mjs';
import { approvalsOf } from '../entry-approvals.mjs';
import { retire } from '../hygiene.mjs';
import { withdrawEnded } from '../landing-approval.mjs';
import { processProject } from '../processor.mjs';
import { readLane, saveLane } from '../state.mjs';
import { summary } from '../summary.mjs';
import { subjects } from './queue-lab.mjs';
import {
  ADA,
  BEA,
  OPERATOR,
  queued,
  twoOwners,
  untilRebuilt,
  rewrite,
} from './waiting-aside-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry } from '../types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */
/** @import { Queued } from './waiting-aside-lab.mjs' */

/** @param {Lab['p']} project - As stored
 * @returns {object} Its own queue settings */
const landOf = ({ providerOverrides }) =>
  /** @type {{land:object}} */ (providerOverrides).land;

/** An approval that was given, and then something other than a moved target.
 * @param {TestServices} t - Services
 * @param {(repo:Queued)=>Promise<unknown>} change - What happens before it lands
 * @param {object} [policy] - Queue settings
 * @returns {Promise<{repo:Queued,given:Entry}>} The work, and its entry as it
 * was approved */
const approvedThen = async (t, change, policy) => {
  await twoOwners(t);
  const repo = await queued(t, ['one'], policy);
  await repo.asked('one');
  await repo.approve('one', ADA);
  await repo.passes(2);
  const given = await repo.entry();
  assert.equal(approvalsOf(given).length, 1);
  await change(repo);
  return { repo, given };
};

/** As 0.2.0 stored an approval before it could outlive a rebuild.
 * @param {Entry} e - Work */
const asBefore = e => {
  e.approvals = e.approvals?.map(a => ({
    by: a.by,
    at: a.at,
    passkey: a.passkey,
    base: a.base,
    candidate: a.candidate,
    review: a.review,
    head: a.head,
  }));
};

for (const driver of DRIVERS) {
  describe(`Work that waits for a person (${driver})`, () => {
    for (const checked of [false, true]) {
      it(`${checked ? 'keeps' : 'drops'} an approval on a moved target ${checked ? 'when required CI is waited for' : 'that nothing checks'}`, async () => {
        await using t = await createTestServices({ driver });
        const policy = { checks: [], waitForRequiredCI: checked };
        const repo = await queued(t, ['one'], policy);
        await repo.asked('one');
        const [first] = await repo.pending();
        const { detail } = await t.services.approvals.get(first.id);
        assert.match(
          String(detail?.context),
          checked
            ? /builds it again and runs the checks again/
            : /Nothing checks this work again once it is rebuilt, so the approval is for this commit only/
        );
        await repo.approve();
        await repo.move('x');
        await repo.passes();

        const now = await repo.entry();
        if (checked) {
          assert.equal(now.state, 'landed', now.reason);
          return;
        }
        assert.equal(now.state, 'needs decision', now.reason);
        assert.deepEqual(approvalsOf(now), []);
        const main = await subjects(repo);
        assert.equal(main.at(-1), 'x');
        await repo.approve();
        await repo.lands('one');
      });
    }

    it('drops an approval of work in line once its giver loses the right', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const repo = await queued(t);
      await repo.asked('one');
      await repo.approve('one', ADA);
      await t.services.people.update('ada', { roles: ['member'] });
      for (const state of ['waiting', 'rebasing', 'repairing']) {
        const lane = await readLane(repo.ctx, repo.p);
        const next = structuredClone(lane);
        Object.assign(next.entries[0], { state });
        delete next.entries[0].candidate;
        await withdrawEnded(repo.ctx, next);
        assert.deepEqual(approvalsOf(next.entries[0]), [], state);
        assert.equal(next.entries[0].state, state);
      }
      // And for good, although the right returns before it is built again.
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      next.entries[0] = {
        ...waitingEntry(next.entries[0]),
        retryAt: t.clock.now() + 60_000,
      };
      await saveLane(repo.ctx, lane, next);
      await repo.passes(2);
      await t.services.people.update('ada', { roles: ['owner'] });
      t.clock.advance(120_000);
      await repo.passes(6);

      const now = await repo.entry();
      assert.equal(now.state, 'needs decision', now.reason);
      assert.deepEqual(approvalsOf(now), []);
    });

    for (const gone of /** @type {const} */ (['removed', 'retired'])) {
      it(`does not read rebuilt work that was ${gone} as approved`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await queued(t);
        await repo.asked('one');
        await repo.approve();
        await repo.move('x');
        await untilRebuilt(repo);
        if (gone === 'removed') {
          const removal = /** @type {const} */ ({ action: 'remove' });
          const input = { ...removal, id: repo.ids.one };
          await control(repo.ctx, input, OPERATOR, true);
        } else {
          const lane = await readLane(repo.ctx, repo.p);
          const next = structuredClone(lane);
          retire(next.entries[0], 'Gone');
          await saveLane(repo.ctx, lane, next);
        }

        const lane = await readLane(repo.ctx, repo.p);
        const [shown] = summary(lane, t.clock.now());
        assert.equal(shown.state, gone);
        assert.equal(shown.category, 'Retired');
        assert.equal(lane.entries[0].ready, undefined);
      });
    }

    for (const [name, file, kept] of [
      ['other lines', 'other', true],
      ['the same line', 'shared', false],
    ]) {
      it(`${kept ? 'keeps' : 'drops'} an approval when a union merge driver meets ${name}`, async () => {
        await using t = await createTestServices({ driver });
        const files = { one: { shared: 'a\nreviewed\nc\n' } };
        const seed = { shared: 'a\nb\nc\n' };
        const repo = await queued(t, ['one'], {}, { files, seed });
        await repo.asked('one');
        await repo.approve('one');
        await repo.work('fetch', '-q', 'origin');
        await repo.work('switch', '-qC', 'moved', 'origin/main');
        await repo.commit('driver', {
          '.gitattributes': '* merge=union\n',
          [String(file)]: 'a\ntarget\nc\n',
        });
        await repo.publish('HEAD');
        for (let i = 0; i < 14; i++) {
          await processProject(repo.ctx, repo.p);
          await repo.serve(async job =>
            job.title.startsWith('Lightweight review') ? 'APPROVED' : undefined
          );
        }

        const now = await repo.entry();
        const main = await subjects(repo);
        if (kept) {
          assert.equal(now.state, 'landed', now.reason);
        } else {
          assert.equal(now.state, 'needs decision', now.reason);
          assert.deepEqual(approvalsOf(now), []);
          assert.equal(main.at(-1), 'driver');
        }
      });
    }

    it('asks again after other settings', async () => {
      await using t = await createTestServices({ driver });
      const { repo, given } = await approvedThen(t, async queue => {
        const { providerOverrides } = queue.p;
        const land = {
          ...landOf(queue.p),
          approvalHours: 12,
        };
        const changed = await t.services.projects.update(queue.p.id, {
          providerOverrides: { ...providerOverrides, land },
        });
        Object.assign(queue.p, changed);
      });
      await repo.passes(1);
      await repo.asked('one');
      const now = await repo.entry();
      assert.deepEqual(approvalsOf(now), []);
      assert.notEqual(now.decisionRef, given.decisionRef);
    });

    it('asks again after other settings reached work that waits in line', async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await approvedThen(t, async () => {});
      // As an earlier release leaves it: built again, its approvals kept.
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      const [e] = next.entries;
      e.state = 'waiting';
      e.approvals = e.approvals?.map(a => ({ ...a, terms: 'other settings' }));
      delete e.decisionRef;
      delete e.candidate;
      delete e.aside;
      await saveLane(repo.ctx, lane, next);
      await repo.asked('one');
      const now = await repo.entry();
      assert.deepEqual(approvalsOf(now), []);
    });

    it('asks again after a rewritten target', async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await approvedThen(t, async queue => {
        // The commit the approval was given on is gone from the branch.
        await queue.work('switch', '-qC', 'rewritten', 'target~1');
        await queue.commit('rewritten', { rewritten: 'rewritten\n' });
        await queue.publish('HEAD');
      });
      await repo.approve('one', BEA);
      await repo.passes();
      const now = await repo.entry();
      assert.equal(now.state, 'needs decision', now.reason);
      assert.deepEqual(approvalsOf(now), []);
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'rewritten');
    });

    it('asks again after a new review', async () => {
      await using t = await createTestServices({ driver });
      const { repo, given } = await approvedThen(t, async queue => {
        const { head } = await queue.entry();
        await queue.review({ id: queue.ids.one, head });
      });
      await repo.asked('one');
      const now = await repo.entry();
      assert.notEqual(now.review, given.review);
      assert.deepEqual(approvalsOf(now), []);
    });

    it('lands nothing after a new commit', async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await approvedThen(t, async queue => {
        const { sourceBranch, id } = await queue.entry();
        await queue.work('fetch', '-q', 'origin');
        await queue.work('switch', '-qC', 'more', 'target');
        await queue.commit('more', { more: 'more\n' });
        const branch = sourceBranch ?? `vespiary/${id}`;
        await queue.work('push', '-qf', 'origin', `HEAD:refs/heads/${branch}`);
      });
      await repo.approve('one', BEA);
      await repo.move('x');
      await repo.passes();
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'x');
    });

    it('asks again after a push that an owner found not to have landed', async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await approvedThen(t, async () => {});
      const lane = await readLane(repo.ctx, repo.p);
      const unknown = structuredClone(lane);
      const [e] = unknown.entries;
      e.state = 'needs verification';
      await saveLane(repo.ctx, lane, unknown);
      const { id, candidate } = e;
      const outcome = /** @type {const} */ ('not-landed');
      const input = { action: 'reconcile', id, candidate, outcome };
      await control(repo.ctx, /** @type {any} */ (input), OPERATOR, true);
      const now = await repo.entry();
      assert.deepEqual(approvalsOf(now), []);
    });

    it('keeps an approval of an earlier release to its own commit', async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await approvedThen(t, async queue => {
        await rewrite(queue, asBefore);
        await queue.move('x');
      });
      await repo.approve('one', BEA);
      await repo.passes();
      const now = await repo.entry();
      assert.equal(now.state, 'needs decision', now.reason);
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'x');
    });

    it('drops an approval of an earlier release with the settings', async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await approvedThen(t, async queue => {
        await rewrite(queue, asBefore);
        const { providerOverrides } = queue.p;
        const land = { ...landOf(queue.p), approvalHours: 12 };
        const changed = await t.services.projects.update(queue.p.id, {
          providerOverrides: { ...providerOverrides, land },
        });
        Object.assign(queue.p, changed);
      });
      await repo.passes(1);
      await repo.asked('one');
      const now = await repo.entry();
      assert.deepEqual(approvalsOf(now), []);
    });

    it('marks nothing for an earlier release on approvals from two builds', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const rules = t.services.settings;
      const confirm = { confirmLoosening: async () => {} };
      await rules.update('landing', { minApprovals: 1 }, confirm);
      const repo = await queued(t);
      await repo.asked('one');
      await repo.approve('one', ADA);
      const first = await repo.entry();
      await repo.move('x');
      // It goes back in line, and the rule gets stricter before it lands.
      await processProject(repo.ctx, repo.p);
      await rules.update('landing', { minApprovals: 2 }, confirm);
      await repo.passes();
      const rebuilt = await repo.entry();
      assert.notEqual(rebuilt.candidate, first.candidate);
      assert.equal(rebuilt.state, 'needs decision', rebuilt.reason);
      await repo.approve('one', BEA);
      const now = await repo.entry();
      assert.equal(now.state, 'approved', now.reason);
      assert.equal(now.approved, undefined);
      await repo.lands('one');
    });
  });
}
