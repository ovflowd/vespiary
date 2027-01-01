import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { addOwner, createUpgradedServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import {
  ADA,
  WAITS,
  ASKS,
  queued,
  passes,
  entry,
  main,
  open,
  approve,
  github,
} from './landing-rights-lab.mjs';

for (const driver of DRIVERS) {
  describe(`Checks behind a standing approval (${driver})`, () => {
    for (const approvalMode of ['standing', 'automatic']) {
      describe(`Final proof for ${approvalMode}`, () => {
        for (const [what, change] of /** @type {const} */ ([
          ['is pending', false],
          ['cannot be given', new Error('no rule')],
        ])) {
          it(`pushes nothing if the proof ${what} right before the push`, async () => {
            await using t = await createUpgradedServices({ driver });
            const repo = await queued(t, ['one'], { approvalMode });
            let atPush = false;
            repo.hooks.required = async () => {
              const { state } = await entry(repo);
              if (state !== 'landing') {
                return true;
              }
              atPush = true;
              if (change) {
                throw change;
              }
              return false;
            };
            const before = await main(repo);
            await passes(repo);
            assert.ok(atPush);
            const stopped = await entry(repo);
            assert.equal(stopped.state, 'needs decision');
            assert.match(String(stopped.reason), change ? ASKS : WAITS);
            const after = await main(repo);
            assert.equal(after, before);
          });
        }

        it('asks for the proof again after a restart before the push', async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await queued(t, ['one'], { approvalMode });
          for (let i = 0; i < 10; i++) {
            const { state } = await entry(repo);
            if (state === 'landing') {
              break;
            }
            await passes(repo, 1);
          }
          // Stop between the pass that decided and the one that pushes.
          const decided = await entry(repo);
          assert.equal(decided.state, 'landing');
          const before = await main(repo);
          repo.hooks.required = async () => false;
          await passes(repo);
          const stopped = await entry(repo);
          assert.equal(stopped.state, 'needs decision');
          const after = await main(repo);
          assert.equal(after, before);
        });

        it('proves the tip of a batch, or asks about each of its members', async () => {
          await using t = await createUpgradedServices({ driver });
          const names = ['one', 'two'];
          const repo = await queued(t, names, { approvalMode, batchSize: 2 });
          const { answer, asked } = await github(repo);
          answer.conclusion = null;
          const before = await main(repo);
          await passes(repo, 12);
          const waiting = await entry(repo, 'two');
          assert.equal(waiting.state, 'needs decision');
          assert.match(String(waiting.reason), WAITS);
          assert.deepEqual([...new Set(asked())], [waiting.candidate]);
          const held = await main(repo);
          assert.equal(held, before);
          answer.status = 404;
          await passes(repo);
          const requests = await open(repo);
          assert.equal(requests, 2);
          for (const name of names) {
            const stopped = await entry(repo, name);
            assert.match(String(stopped.reason), ASKS);
            await approve(repo, ADA, name);
          }
          await passes(repo);
          const landed = await main(repo);
          assert.equal(landed, waiting.candidate);
        });
      });
    }

    for (const renew of [false, true]) {
      it(`reconsiders a selected batch when the grant is ${renew ? 'renewed later' : 'replaced by another owner'}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t, ['one', 'two'], { batchSize: 2 });
        await addOwner(t, 'bea');
        repo.hooks.required = async () => false;
        await passes(repo);
        await approve(repo, ADA, 'one');
        repo.hooks.required = async () => true;
        for (let i = 0; i < 12; i++) {
          const first = await entry(repo);
          if (first.state === 'landing') {
            break;
          }
          await passes(repo, 1);
        }
        const selected = await entry(repo, 'two');
        assert.equal(selected.actor, ADA);
        if (renew) {
          t.clock.advance(1000);
        }
        await control(
          repo.ctx,
          { action: 'grant', id: repo.p.id },
          renew ? ADA : 'person:bea',
          true
        );
        for (const name of ['one', 'two']) {
          const reset = await entry(repo, name);
          assert.equal(reset.state, 'needs decision');
          assert.equal(reset.actor, undefined);
          assert.equal(reset.approved, name === 'one' ? ADA : undefined);
        }
        await passes(repo);
        const last = await entry(repo, 'two');
        assert.equal(last.state, renew ? 'needs decision' : 'landed');
      });
    }

    it('lands a batch once its tip passed', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one', 'two'], { batchSize: 2 });
      const { asked } = await github(repo);
      await passes(repo, 12);
      const first = await entry(repo);
      const last = await entry(repo, 'two');
      assert.deepEqual([first.state, last.state], ['landed', 'landed']);
      assert.deepEqual([...new Set(asked())], [last.candidate]);
    });
  });
}
