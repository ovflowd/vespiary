import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { addOwner, createUpgradedServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import { replaced } from '../range-approval.mjs';
import { tidy } from '../retention.mjs';
import { readLane } from '../state.mjs';
import {
  ADA,
  WAITS,
  queued,
  passes,
  entry,
  main,
  approve,
  moveTarget,
  openRequests,
  choose,
  PARK,
  longWait,
  github,
} from './landing-rights-lab.mjs';
import { activateGrant, entriesOf, lab, submitAll } from './queue-lab.mjs';

for (const driver of DRIVERS) {
  describe(`A long wait behind a standing approval (${driver})`, () => {
    it('asks a person once after half an hour, and lands if the checks pass first', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one', 'two']);
      let pass = false;
      repo.hooks.required = async () => pass;
      const before = await main(repo);
      await passes(repo);
      t.clock.advance(29 * MINUTE_MS);
      await passes(repo, 3);
      const early = await openRequests(repo);
      assert.equal(early.length, 0);
      t.clock.advance(2 * MINUTE_MS);
      await passes(repo, 3);
      const [first] = await openRequests(repo);
      assert.ok(first);
      assert.match(first.detail.context, /waits for required checks/);
      t.clock.advance(10 * MINUTE_MS);
      await passes(repo, 6);
      const still = await openRequests(repo);
      assert.deepEqual(
        still.map(request => request.ref),
        [first.ref]
      );
      const behind = await entry(repo, 'two');
      assert.equal(behind.state, 'waiting');
      const held = await main(repo);
      assert.equal(held, before);
      pass = true;
      await passes(repo, 16);
      const done = await entry(repo);
      assert.equal(done.state, 'landed');
      const closed = await t.services.approvals.get(first.ref);
      assert.equal(closed.state, 'cancelled');
    });

    it('starts the half hour over for another candidate', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      repo.hooks.required = async () => false;
      await passes(repo);
      const first = await entry(repo);
      t.clock.advance(20 * MINUTE_MS);
      await moveTarget(repo);
      t.clock.advance(20 * MINUTE_MS);
      await passes(repo, 3);
      const rebuilt = await entry(repo);
      assert.match(String(rebuilt.candidate), /^[a-f0-9]{40}$/);
      assert.notEqual(rebuilt.candidate, first.candidate);
      const early = await openRequests(repo);
      assert.equal(early.length, 0);
      t.clock.advance(11 * MINUTE_MS);
      await passes(repo, 3);
      const due = await openRequests(repo);
      assert.equal(due.length, 1);
    });

    it('starts the half hour over when a batch gets another tip', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one', 'two'], { batchSize: 2 });
      repo.hooks.required = async () => false;
      await passes(repo, 12);
      const first = await entry(repo);
      t.clock.advance(20 * MINUTE_MS);
      const id = repo.ids.two;
      await control(repo.ctx, { action: 'remove', id }, ADA, true);
      await passes(repo, 4);
      t.clock.advance(20 * MINUTE_MS);
      await passes(repo, 3);
      // The first member stayed as it was, and the commit to check did not.
      const alone = await entry(repo);
      assert.equal(alone.candidate, first.candidate);
      assert.match(String(alone.reason), WAITS);
      const early = await openRequests(repo);
      assert.equal(early.length, 0);
      t.clock.advance(11 * MINUTE_MS);
      await passes(repo, 3);
      const due = await openRequests(repo);
      assert.equal(due.length, 1);
    });

    for (const scenario of [
      'refusal',
      'history',
      'revoked',
      'retention',
      'cycle',
    ]) {
      it(`follows replacements enrolled out of creation order (${scenario})`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await longWait(t, ['one'], { mergeMethod: 'keep' });
        const { ctx, p, work, commit, submit, review } = repo;
        const first = await entry(repo);
        const target = await main(repo);
        if (scenario === 'refusal') {
          await choose(repo, 'operator', PARK);
        }
        await control(ctx, { action: 'remove', id: first.id }, ADA, true);
        // Create the eventual winner first, but enroll its sibling first.
        await work('switch', '-qC', 'winner', first.head);
        await commit('winner', { winner: 'winner\n' });
        const winner = await submit(first.head, first.id);
        await work('switch', '-qC', 'sibling', first.head);
        await commit('sibling', { sibling: 'sibling\n' });
        const sibling = await submit(first.head, first.id);
        await review(sibling);
        await control(ctx, { action: 'remove', id: sibling.id }, ADA, true);
        await review(winner);
        await work('switch', '-q', 'winner');
        if (scenario === 'refusal') {
          await work('merge', '-q', '--no-edit', target);
        }
        await commit('last', { last: 'last\n' });
        const last = await submit(
          scenario === 'refusal' ? target : winner.head,
          winner.id
        );
        await review(last);
        repo.checks.pass = true;
        if (scenario === 'retention' || scenario === 'cycle') {
          const lane = await readLane(ctx, p);
          const tip = lane.entries.find(row => row.id === last.id);
          assert.ok(tip);
          if (scenario === 'cycle') {
            tip.supersededBy = first.id;
            assert.deepEqual(
              replaced(lane, tip).map(row => row.id),
              [winner.id, sibling.id, first.id]
            );
          } else {
            t.clock.advance(2 * 24 * 60 * MINUTE_MS);
            await tidy(ctx, p, lane, { historyDays: 1, staleDays: 1 });
            assert.deepEqual(
              new Set(lane.entries.map(row => row.id)),
              new Set([first.id, sibling.id, winner.id, last.id])
            );
          }
          return;
        }
        if (scenario === 'refusal') {
          await passes(repo);
          const rows = await entriesOf(repo);
          const parked = rows.get(last.id);
          assert.equal(parked?.state, 'needs decision');
          assert.match(String(parked.reason), /answered without approving it/);
        } else {
          const result = await repo.drain(last.id, {
            async authorize() {
              if (scenario === 'revoked') {
                const approval = await repo.jobs.latestReview(first.id);
                assert.ok(approval);
                await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
                  JSON.stringify({
                    ...approval.metadata,
                    verdict: 'CHANGES REQUESTED',
                  }),
                  approval.id,
                ]);
              }
            },
          });
          if (scenario === 'history') {
            assert.equal(result.entry.state, 'landed', result.entry.reason);
            const parents = await repo.run('show', '-s', '--format=%P', 'main');
            assert.equal(parents, `${target} ${last.head}`);
            return;
          }
          assert.equal(result.entry.state, 'failed');
          assert.match(
            String(result.entry.reason),
            /earlier approval in the reviewed range/
          );
        }
        const after = await main(repo);
        assert.equal(after, target);
      });
    }

    it('asks once for each member of a waiting batch', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await longWait(t, ['one', 'two'], { batchSize: 2 });
      await passes(repo);
      const both = await openRequests(repo);
      assert.equal(both.length, 2);
      repo.checks.pass = true;
      await passes(repo);
      const first = await entry(repo);
      const last = await entry(repo, 'two');
      assert.deepEqual([first.state, last.state], ['landed', 'landed']);
      const left = await openRequests(repo);
      assert.equal(left.length, 0);
    });

    it('clears the check wait on every member of a mixed-approval batch', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await lab(t, {
        batchSize: 3,
        batchWaitSeconds: 0,
        waitForRequiredCI: false,
        requiredChecks: [],
      });
      await addOwner(t, 'ada');
      const start = await main(repo);
      await repo.work('switch', '-qC', 'one', start);
      await repo.commit('one', { one: 'one\n' });
      const first = await repo.submit(start);
      await repo.review(first);
      t.clock.advance(1);
      await activateGrant(repo, ADA);
      const covered = await submitAll(repo, ['two', 'three']);
      const batch = { ...repo, ids: { one: first.id, ...covered } };
      const before = await main(repo);

      repo.hooks.required = async () => false;
      await passes(repo);
      t.clock.advance(31 * MINUTE_MS);
      await passes(repo, 3);
      const oldest = await entry(batch);
      assert.ok(oldest.decisionRef);
      const two = await entry(batch, 'two');
      const three = await entry(batch, 'three');
      assert.match(String(two.reason), WAITS);
      assert.match(String(three.reason), WAITS);

      await approve(batch, ADA, 'two');
      const approved = await entry(batch, 'two');
      assert.equal(approved.approved, ADA);
      assert.match(String(approved.reason), WAITS);

      /** @type {string[]} */
      const reads = [];
      repo.hooks.required = async sha => {
        reads.push(sha);
        return true;
      };
      await passes(repo);
      assert.ok(reads.length);
      for (const name of ['one', 'two', 'three']) {
        const member = await entry(batch, name);
        assert.doesNotMatch(String(member.reason), WAITS, name);
      }
      const pending = await entry(batch);
      assert.equal(pending.state, 'needs decision');
      const asked = await openRequests(batch);
      assert.equal(asked.length, 1);
      assert.equal(pending.approved, undefined);
      // The waiting member is set aside, so approved and covered work lands.
      const landedTwo = await entry(batch, 'two');
      assert.equal(landedTwo.state, 'landed');
      const landedThree = await entry(batch, 'three');
      assert.equal(landedThree.state, 'landed');
      await repo.work('fetch', '-q', 'origin');
      const after = await main(repo);
      const landed = await repo.work(
        'log',
        '--format=%s',
        `${before}..${after}`
      );
      assert.deepEqual(String(landed).trim().split('\n'), ['three', 'two']);
    });

    it('shows a check name from the host as plain text', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      const name = 'test\u202e\u001b[31m\n[x](http://evil.test)';
      const { answer: host } = await github(repo);
      host.checks = [{ context: name, app_id: null }];
      host.conclusion = null;
      repo.ctx.requiredChecks = async () => async () => {
        throw conflict(`Required CI failed: ${name}`);
      };
      await passes(repo);
      const stopped = await entry(repo);
      assert.match(String(stopped.reason), /Required CI failed: test /);
      assert.doesNotMatch(String(stopped.reason), /[\p{Cc}\p{Cf}]/u);
      const [request] = await openRequests(repo);
      assert.doesNotMatch(JSON.stringify(request.detail), /evil/);
    });

    it('waits while the host lists fewer results than it has', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      const { answer: host } = await github(repo);
      host.total = 101;
      const before = await main(repo);
      await passes(repo);
      const waiting = await entry(repo);
      assert.match(String(waiting.reason), WAITS);
      const held = await main(repo);
      assert.equal(held, before);
      host.total = 1;
      await passes(repo);
      const done = await entry(repo);
      assert.equal(done.state, 'landed');
    });
  });
}
