import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { addOwner, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { turnedDownBy } from '../approvals.mjs';
import { control } from '../control.mjs';
import { addApproval, approvalsOf } from '../entry-approvals.mjs';
import { readLane, saveLane } from '../state.mjs';
import { ADA, BEA, passkey, tested } from './landing-minimum-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry } from '../merge.mjs' */
/** @import { Approval } from '../../../services/models.d.ts' */

/** Answer the open request with Keep parked.
 * @param {TestServices} t - Services
 * @param {Awaited<ReturnType<typeof tested>>} repo - Its work
 * @param {string} by - Who
 * @param {string} [name] - Which entry */
const park = async (t, repo, by, name = 'one') => {
  const { decisionRef } = await repo.entry(name);
  await t.services.approvals.decide(String(decisionRef), {
    approve: true,
    option: 'Keep parked',
    by,
    via: 'web',
    roles: ['owner'],
  });
  t.clock.advance(1);
};

/** Queue another round of the work as `two`.
 * @param {Awaited<ReturnType<typeof tested>>} repo - Its work
 * @param {string} parent - The round before */
const nextRound = async (repo, parent) => {
  await repo.work('switch', '-qC', 'two', 'one');
  await repo.commit('round two', { two: '2\n' });
  const reviewedFrom = await repo.run('rev-parse', 'main~1');
  const next = await repo.submit(reviewedFrom, parent);
  await repo.review(next);
  repo.ids.two = next.id;
};

/** @param {Awaited<ReturnType<typeof tested>>} repo - Its work
 * @param {string} name - Entry whose rejection an owner withdraws
 * @param {string} [actor] - Who
 * @returns {Promise<void | { tip: string; outcome: string; explanation: string; }>} The outcome of the command.
 */
const withdrawOn = (repo, name, actor = ADA) =>
  control(
    repo.ctx,
    { action: 'withdraw-rejection', id: repo.ids[name] },
    actor,
    true
  );

/** Make two open entries rounds of the same work, which the queue itself does
 * not leave behind.
 * @param {Awaited<ReturnType<typeof tested>>} repo - Its work */
const sameSeries = async repo => {
  const lane = await readLane(repo.ctx, repo.p);
  const next = structuredClone(lane);
  const [one, two] = next.entries;
  two.series = one.series;
  await saveLane(repo.ctx, lane, next);
};

/** Keep an entry parked right after the answers about it were first read, so
 * the answer arrives while a command about the queue still runs.
 * @param {TestServices} t - Services
 * @param {Awaited<ReturnType<typeof tested>>} repo - Its work
 * @param {string} name - Entry */
const parkOnceRead = (t, repo, name) => {
  const { approvals } = repo.ctx.services;
  const { answersTo } = approvals;
  let waiting = true;
  approvals.answersTo = async ids => {
    const answers = await answersTo(ids);
    if (waiting && ids.includes(String(repo.ids[name]))) {
      waiting = false;
      await park(t, repo, BEA, name);
    }
    return answers;
  };
};

/** A request as a job may file one, with whatever detail it likes.
 * @param {TestServices} t - Services
 * @param {string} jobId - Its job
 * @returns {Promise<Approval>} The filed request.
 */
const ask = (t, jobId) =>
  t.services.approvals.create({
    kind: 'merge',
    summary: 'Something else',
    requestedBy: 'agent',
    jobId,
    detail: { landing: { base: 'main' }, options: 5 },
    timeoutSec: 5,
  });

/** @param {TestServices} t - Services
 * @param {string} id - Request
 * @param {boolean} approve - The answer
 * @param {string} by - Who
 * @returns {Promise<Approval & { selfDecision: boolean; }>} The answered request.
 */
const answer = (t, id, approve, by) =>
  t.services.approvals.decide(id, {
    approve,
    by,
    via: 'web',
    roles: ['owner'],
    personId: by.slice(7),
  });

for (const driver of DRIVERS) {
  describe(`The landing approval rule (${driver})`, () => {
    it('lets a rejection hold work against every approval until it is withdrawn', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { decisionRef, id } = await repo.entry();
      await t.services.approvals.decide(String(decisionRef), {
        approve: true,
        option: 'Keep parked',
        by: BEA,
        via: 'web',
        roles: ['owner'],
      });
      await assert.rejects(repo.approve(ADA), {
        message: 'bea turned this down. Withdraw that before you approve.',
      });
      const withdraw = /** @type {const} */ ({
        action: 'withdraw-rejection',
        id,
      });
      await assert.rejects(control(repo.ctx, withdraw, 'token:agent', true), {
        code: 'E_FORBIDDEN',
      });
      await assert.rejects(control(repo.ctx, withdraw, ADA, false), {
        code: 'E_FORBIDDEN',
      });
      // An approval that was there before the rejection counts for nothing.
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      addApproval(next.entries[0], { by: ADA, at: 1 });
      await saveLane(repo.ctx, lane, next);
      await repo.passes();
      await repo.held();
      await control(repo.ctx, withdraw, ADA, true);
      await repo.passes();
      const done = await repo.entry();
      assert.equal(done.state, 'landed', done.reason);
    });

    it('keeps a rejection for the next round when the rejected one was removed', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { id } = await repo.entry();
      await park(t, repo, BEA);
      const removal = /** @type {const} */ ({ action: 'remove', id });
      await control(repo.ctx, removal, 'token:agent', false);
      await nextRound(repo, id);
      await repo.passes();
      await assert.rejects(repo.approve(ADA, 'two'), {
        message: 'bea turned this down. Withdraw that before you approve.',
      });
      await repo.passes();
      await repo.held();
    });

    it('keeps a rejected entry past the history, so no standing approval lands the next round', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, {
        rules: { minApprovals: 1 },
        policy: { approvalMode: 'standing', historyDays: 1, staleDays: 1 },
      });
      const { id } = await repo.entry();
      await park(t, repo, BEA);
      const removal = /** @type {const} */ ({ action: 'remove', id });
      await control(repo.ctx, removal, 'token:agent', false);
      t.clock.advance(2 * 86_400_000);
      await repo.passes();
      await repo.grant();
      t.clock.advance(1);
      await nextRound(repo, id);
      await repo.passes();
      await repo.held();
    });

    it('does not bring a withdrawn rejection back with the next round', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { id } = await repo.entry();
      await park(t, repo, BEA);
      const withdraw = /** @type {const} */ ({
        action: 'withdraw-rejection',
        id,
      });
      await control(repo.ctx, withdraw, ADA, true);
      t.clock.advance(1);
      await nextRound(repo, id);
      await repo.passes();
      await repo.approve(ADA, 'two');
      await repo.passes();
      const done = await repo.entry('two');
      assert.equal(done.state, 'landed', done.reason);
    });

    it('takes no withdrawal on a replaced round, so what was approved before a later no stays void', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t);
      await nextRound(repo, repo.ids.one);
      await repo.passes();
      await repo.approve(BEA, 'two');
      await repo.passes();
      t.clock.advance(1);
      await park(t, repo, BEA, 'two');
      await assert.rejects(withdrawOn(repo, 'one'), { code: 'E_CONFLICT' });
      await assert.rejects(repo.approve(ADA, 'two'), /bea turned this down/);
      await withdrawOn(repo, 'two');
      t.clock.advance(1);
      await repo.approve(ADA, 'two');
      await repo.passes();
      await repo.held();
      const entry = await repo.entry('two');
      assert.deepEqual(
        approvalsOf(entry).map(({ by }) => by),
        [ADA]
      );
    });

    it('takes no withdrawal on a replaced round, so a later no still ends the standing approval', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, {
        rules: { minApprovals: 1 },
        policy: { approvalMode: 'standing' },
      });
      await park(t, repo, ADA);
      const input = /** @type {const} */ ({ action: 'grant', id: repo.p.id });
      await control(repo.ctx, { ...input, passkey: 'key-bea' }, BEA, true);
      t.clock.advance(1);
      await nextRound(repo, repo.ids.one);
      await repo.passes();
      await park(t, repo, BEA, 'two');
      await assert.rejects(withdrawOn(repo, 'one'), { code: 'E_CONFLICT' });
      await withdrawOn(repo, 'two');
      const { grant } = await readLane(repo.ctx, repo.p);
      assert.equal(grant, undefined);
      await repo.passes();
      await repo.held();
    });

    it('takes no withdrawal of another rejection from the author while somebody else can approve', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, {
        rules: { minApprovals: 1, countOwnApprovals: false },
        policy: { approvalMode: 'standing' },
      });
      await addOwner(t, 'cy');
      await passkey(t, 'cy');
      await park(t, repo, BEA);
      await repo.grant();
      t.clock.advance(1);
      await nextRound(repo, repo.ids.one);
      await repo.passes(2);
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      for (const e of next.entries) {
        e.people = ['person:cy'];
      }
      await saveLane(repo.ctx, lane, next);
      await repo.passes(3);
      await assert.rejects(withdrawOn(repo, 'two', 'person:cy'), {
        code: 'E_FORBIDDEN',
        message:
          'bea turned this down. This continues work you queued or wrote, so another person has to approve it.',
      });
      await repo.passes();
      await repo.held();
      await withdrawOn(repo, 'two');
    });

    for (const how of /** @type {const} */ ([
      'nobody else can approve',
      'own approvals count',
    ])) {
      it(`lets the author withdraw another rejection when ${how}`, async () => {
        await using t = await createTestServices({ driver });
        const countOwnApprovals = how === 'own approvals count';
        const repo = await tested(t, {
          rules: { minApprovals: 1, countOwnApprovals },
        });
        const lane = await readLane(repo.ctx, repo.p);
        const next = structuredClone(lane);
        next.entries[0].people = [ADA];
        await saveLane(repo.ctx, lane, next);
        await park(t, repo, BEA);
        if (!countOwnApprovals) {
          await t.services.people.update('bea', { roles: ['member'] });
          // For a day Bea still counts as somebody who could.
          await assert.rejects(withdrawOn(repo, 'one'), {
            code: 'E_FORBIDDEN',
          });
          t.clock.advance(25 * 3_600_000);
        }
        await withdrawOn(repo, 'one');
        await repo.approve(ADA);
        await repo.passes();
        const done = await repo.entry();
        assert.equal(done.state, 'landed', done.reason);
      });
    }

    it('takes back nothing said about a newer round on an older one', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, {
        rules: { minApprovals: 1 },
        names: ['one', 'two'],
      });
      await sameSeries(repo);
      const request = await ask(t, repo.ids.two);
      await answer(t, request.id, false, BEA);
      t.clock.advance(1);
      const vetoes = async () => {
        const lane = await readLane(repo.ctx, repo.p);
        const two = await repo.entry('two');
        const turned = await turnedDownBy(repo.ctx, lane, two);
        return turned.vetoes;
      };
      await withdrawOn(repo, 'one');
      const withdrawn = await vetoes();
      assert.deepEqual(withdrawn, [BEA]);
      // Nor does their own approval of the older one.
      await repo.approve(BEA);
      const approved = await vetoes();
      assert.deepEqual(approved, [BEA]);
    });

    it('drops what those it takes back had approved on every open round', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { names: ['one', 'two'] });
      await sameSeries(repo);
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      addApproval(next.entries[1], { by: BEA, at: 1 });
      await saveLane(repo.ctx, lane, next);
      await park(t, repo, BEA);
      await withdrawOn(repo, 'one');
      const entry = await repo.entry('two');
      assert.deepEqual(approvalsOf(entry), []);
    });

    it('does not count again what somebody approved before they said no', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t);
      const { id } = await repo.entry();
      await repo.approve(ADA);
      await repo.passes();
      t.clock.advance(1);
      await park(t, repo, ADA);
      const withdraw = /** @type {const} */ ({
        action: 'withdraw-rejection',
        id,
      });
      await control(repo.ctx, withdraw, BEA, true);
      t.clock.advance(1);
      await repo.approve(BEA);
      await repo.passes();
      await repo.held();
      const entry = await repo.entry();
      assert.deepEqual(
        approvalsOf(entry).map(({ by }) => by),
        [BEA]
      );
    });

    it('ends the standing approval of whoever said no, when another takes it back', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, {
        policy: { approvalMode: 'standing' },
        first: grant => grant(),
      });
      const { id } = await repo.entry();
      await park(t, repo, ADA);
      const withdraw = /** @type {const} */ ({
        action: 'withdraw-rejection',
        id,
      });
      await control(repo.ctx, withdraw, BEA, true);
      t.clock.advance(1);
      await repo.approve(BEA);
      await repo.passes();
      await repo.held();
      const { grant } = await readLane(repo.ctx, repo.p);
      assert.equal(grant, undefined);
    });

    it('takes no veto from a request a job filed, whatever it says', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { id } = await repo.entry();
      const dropped = await ask(t, id);
      await t.services.approvals.cancel(dropped.id, { by: 'agent' });
      await ask(t, id);
      t.clock.advance(10_000);
      await t.services.approvals.expireDue();
      const other = await ask(t, id);
      await answer(t, other.id, true, BEA);
      await repo.approve(ADA);
      await repo.passes();
      const done = await repo.entry();
      assert.equal(done.state, 'landed', done.reason);
    });

    it('stops a standing approval for any answered request, and vetoes a denied one', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, {
        policy: { approvalMode: 'standing' },
        first: grant => grant(),
      });
      const { id } = await repo.entry();
      const other = await ask(t, id);
      await answer(t, other.id, true, ADA);
      await repo.approve(BEA);
      await repo.passes();
      await repo.held();
      t.clock.advance(1);
      const refused = await ask(t, id);
      await answer(t, refused.id, false, BEA);
      await assert.rejects(repo.approve(ADA), {
        message: 'bea turned this down. Withdraw that before you approve.',
      });
    });

    it('keeps a rejection however many answers came after it', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { decisionRef, id } = await repo.entry();
      await t.services.approvals.decide(String(decisionRef), {
        approve: true,
        option: 'Keep parked',
        by: BEA,
        via: 'web',
        roles: ['owner'],
      });
      for (let i = 0; i < 201; i++) {
        t.clock.advance(1);
        const later = await t.services.approvals.create(
          {
            kind: 'land',
            summary: 'Later',
            requestedBy: 'agent',
            detail: { queue: 'demo' },
            jobId: id,
          },
          { system: true }
        );
        await t.services.approvals.cancel(later.id, { by: 'merge-queue' });
      }
      await assert.rejects(repo.approve(ADA), {
        message: 'bea turned this down. Withdraw that before you approve.',
      });
    });

    it('keeps a rejection that arrives while another is withdrawn', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      parkOnceRead(t, repo, 'one');
      await withdrawOn(repo, 'one');
      await assert.rejects(repo.approve(ADA), {
        message: 'bea turned this down. Withdraw that before you approve.',
      });
      await repo.passes();
      await repo.held();
      await withdrawOn(repo, 'one');
      await repo.approve(ADA);
      await repo.passes();
      const done = await repo.entry();
      assert.equal(done.state, 'landed', done.reason);
    });

    it('withdraws an earlier rejection and keeps a newer one of the same person', async () => {
      await using t = await createTestServices({ driver });
      const rules = { minApprovals: 1 };
      const repo = await tested(t, { rules, names: ['one', 'two'] });
      await repo.passes();
      await sameSeries(repo);
      await park(t, repo, BEA);
      parkOnceRead(t, repo, 'two');
      await withdrawOn(repo, 'two');
      await assert.rejects(repo.approve(ADA, 'two'), {
        message: 'bea turned this down. Withdraw that before you approve.',
      });
    });

    it('takes back a rejection when the same person approves', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { decisionRef } = await repo.entry();
      await t.services.approvals.decide(String(decisionRef), {
        approve: true,
        option: 'Keep parked',
        by: BEA,
        via: 'web',
        roles: ['owner'],
      });
      repo.t.clock.advance(1);
      await repo.approve(BEA);
      await repo.passes();
      const done = await repo.entry();
      assert.equal(done.state, 'landed', done.reason);
    });
  });
}
