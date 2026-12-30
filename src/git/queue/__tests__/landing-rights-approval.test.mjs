import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { createUpgradedServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { fileDecision, landingDecision } from '../landing-decision.mjs';
import { readLane, saveLane } from '../state.mjs';
import {
  ADA,
  queued,
  passes,
  entry,
  main,
  open,
  approve,
  moveTarget,
  openRequests,
  choose,
  LAND,
  PARK,
  github,
} from './landing-rights-lab.mjs';

for (const driver of DRIVERS) {
  for (const names of [['one'], ['one', 'two']]) {
    it(`respects individual approval while selected checks wait (batch size ${names.length}) on ${driver}`, async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, names, {
        approvalMode: 'per-entry',
        checks: [['npm', 'test']],
        requiredChecks: ['test'],
        batchSize: names.length,
        batchWaitSeconds: 0,
      });
      const before = await main(repo);
      await passes(repo, 12);
      const [request] = await openRequests(repo);
      for (const name of names) {
        await approve(repo, ADA, name);
      }
      await passes(repo, 1);
      const selected = await entry(repo);
      assert.equal(selected.state, 'landing');
      repo.hooks.required = async () => false;
      await passes(repo, 1);
      t.clock.advance(31 * MINUTE_MS);
      await passes(repo, 2);
      const pending = await open(repo);
      assert.equal(pending, 0);
      const held = await main(repo);
      assert.equal(held, before);

      await assert.rejects(
        fileDecision(
          repo.ctx,
          { ...request.detail, title: request.title },
          {
            by: 'token:orchestrator',
          }
        ),
        /already authorized/
      );

      // Older leaders could leave a second request alongside a direct approval.
      const old = await readLane(repo.ctx, repo.p);
      const lane = structuredClone(old);
      const last = lane.entries.at(-1);
      assert.ok(last?.approved);
      const pendingEntry = { ...last, approved: undefined };
      await landingDecision(repo.ctx, lane, pendingEntry);
      assert.ok(pendingEntry.decisionRef);
      last.decisionRef = pendingEntry.decisionRef;
      await saveLane(repo.ctx, old, lane);
      await choose(repo, 'ada', PARK, names.at(-1));
      repo.hooks.required = async () => true;
      await passes(repo);
      const parked = await entry(repo, names.at(-1));
      assert.equal(parked.approved, undefined);
      assert.equal(parked.state, 'needs decision');
      // What stays approved in a batch lands without the parked member.
      const first = await entry(repo);
      const target = await main(repo);
      assert.equal(target, names.length > 1 ? first.candidate : before);
      await approve(repo, ADA, names.at(-1));
      await passes(repo);
      const done = await entry(repo, names.at(-1));
      assert.equal(done.state, 'landed', done.reason);
      const landed = await main(repo);
      assert.equal(landed, done.candidate);
    });
  }

  it(`requires complete CI results before asking and pushing on ${driver}`, async () => {
    await using t = await createUpgradedServices({ driver });
    const repo = await queued(t, ['one'], {
      approvalMode: 'per-entry',
      waitForRequiredCI: true,
    });
    const { answer } = await github(repo);
    const before = await main(repo);
    answer.total = 101;
    await passes(repo);
    const pending = await open(repo);
    assert.equal(pending, 0);
    const retry = await entry(repo);
    assert.match(String(retry.reason), /incomplete.*retry/i);
    t.clock.advance(MINUTE_MS);
    answer.total = 1;
    await passes(repo);
    await choose(repo, 'ada', LAND);
    await passes(repo, 1);
    answer.conclusion = null;
    await passes(repo);
    const after = await main(repo);
    assert.equal(after, before);
  });
  describe(`Required checks behind an approval (${driver})`, () => {
    for (const reason of ['reader failure', 'empty protection']) {
      it(`honors a commit-only decision after ${reason}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t, ['one'], {
          approvalMode: 'per-entry',
          waitForRequiredCI: true,
          checks: [],
        });
        if (reason === 'reader failure') {
          repo.hooks.required = async (_, mode) => {
            if (mode === 'configured') {
              repo.hooks.required = async () => true;
              throw new Error('Unavailable');
            }
            return true;
          };
          await passes(repo);
        } else {
          const { answer } = await github(repo);
          const named = answer.checks;
          answer.checks = [];
          await passes(repo);
          answer.checks = named;
        }
        const [request] = await openRequests(repo);
        assert.equal(
          request.detail.options[0].consequence,
          'Authorize this tested candidate only.'
        );
        const before = await entry(repo);
        await choose(repo, 'ada', LAND);
        await moveTarget(repo);
        const rebuilt = await entry(repo);
        assert.notEqual(rebuilt.candidate, before.candidate);
        assert.equal(
          rebuilt.state,
          'needs decision',
          rebuilt.reason ?? 'rebuilt entry state'
        );
        assert.deepEqual(rebuilt.approvals, []);
        const pending = await open(repo);
        assert.equal(pending, 1);
      });
    }

    for (const names of [['one'], ['one', 'two']]) {
      for (const stage of ['checking', 'landing']) {
        it(`asks again when rebuilt work loses named CI during ${stage} (${names.join(', ')})`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await queued(t, names, {
            approvalMode: 'per-entry',
            waitForRequiredCI: true,
            checks: [],
            batchSize: names.length,
          });
          const { answer } = await github(repo);
          await passes(repo, 12);
          for (const name of names) {
            await approve(repo, ADA, name);
          }
          answer.conclusion = undefined;
          await moveTarget(repo);
          const rebuilt = await entry(repo);
          assert.equal(
            rebuilt.state,
            'checking',
            rebuilt.reason ?? 'rebuilt entry state'
          );
          assert.equal(rebuilt.approvals?.length, 1);
          if (stage === 'landing') {
            answer.conclusion = 'success';
            await passes(repo, 1);
            const approved = await entry(repo);
            assert.ok(approved.ready);
          }
          answer.checks = [];
          await passes(repo, 12);
          const target = await main(repo);
          assert.equal(target, rebuilt.base);
          for (const name of names) {
            const waiting = await entry(repo, name);
            assert.equal(
              waiting.state,
              'needs decision',
              waiting.reason ?? 'waiting entry state'
            );
            assert.deepEqual(waiting.approvals, []);
          }
          const pending = await open(repo);
          assert.equal(pending, names.length);
        });
      }
    }

    it('asks again after rebuilding when required CI names no check', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one'], {
        approvalMode: 'per-entry',
        waitForRequiredCI: true,
        checks: [],
      });
      const { answer } = await github(repo);
      answer.checks = [];
      await passes(repo);
      const before = await entry(repo);
      assert.equal(before.state, 'needs decision', before.reason);
      await approve(repo, ADA);
      await moveTarget(repo);

      const rebuilt = await entry(repo);
      assert.notEqual(rebuilt.candidate, before.candidate);
      assert.equal(
        rebuilt.state,
        'needs decision',
        rebuilt.reason ?? 'rebuilt entry state'
      );
      assert.notEqual(rebuilt.decisionRef, before.decisionRef);
      assert.deepEqual(rebuilt.approvals, []);
      const pending = await open(repo);
      assert.equal(pending, 1);
      await approve(repo, ADA);
      await passes(repo);
      const landed = await main(repo);
      assert.equal(landed, rebuilt.candidate);
    });

    for (const waitForRequiredCI of [false, true]) {
      it(`leaves what a person approved as it was, ${waitForRequiredCI ? 'waiting' : 'not waiting'} for required checks`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t, ['one'], {
          approvalMode: 'per-entry',
          waitForRequiredCI,
        });
        /** @type {(boolean|'configured'|undefined)[]} */
        const read = [];
        repo.hooks.required = async (_, named) => {
          read.push(named);
          return true;
        };
        if (waitForRequiredCI) {
          // A rule that names no check passed for a person before, and does so.
          const { answer } = await github(repo);
          answer.checks = [];
        }
        await passes(repo);
        await approve(repo, ADA);
        await passes(repo);
        const done = await entry(repo);
        assert.equal(done.state, 'landed');
        assert.deepEqual(read, []);
      });
    }
  });
}
