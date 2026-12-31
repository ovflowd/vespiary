import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { readLane, saveLane } from '../state.mjs';
import { allow } from './orchestrator-approval-lab.mjs';
import { subjects } from './queue-lab.mjs';
import { queued } from './waiting-aside-lab.mjs';

for (const driver of DRIVERS) {
  describe(`Work that waits for a person (${driver})`, () => {
    for (const batchSize of [1, 4]) {
      it(`lands ten others past a job that waits (batches of ${batchSize})`, async () => {
        await using t = await createTestServices({ driver });
        const others = [...'abcdefghij'];
        const repo = await queued(t, ['waits', ...others], { batchSize });
        const { ctx, p, work, commit, submit, review, run, ids } = repo;
        await work('switch', '-qC', 'dependent', 'target');
        await commit('dependent', { dependent: 'dependent\n' });
        const tip = await run('rev-parse', 'main');
        const dependent = await submit(tip);
        await review(dependent);
        ids.dependent = dependent.id;
        const lane = await readLane(ctx, p);
        const depending = structuredClone(lane);
        for (const row of depending.entries) {
          if (row.id === dependent.id) {
            row.depends = [ids.waits];
          }
        }
        await saveLane(ctx, lane, depending);

        await repo.asked('waits', ...others);
        const before = await repo.entry('waits');
        const started = await repo.jobsFor('waits');
        for (const name of others) {
          await repo.approve(name);
        }
        await repo.lands(...others);
        await repo.passes(3);

        const after = await repo.entry('waits');
        assert.equal(after.state, 'needs decision');
        assert.equal(after.candidate, before.candidate);
        const open = await repo.pending();
        assert.deepEqual(
          open.map(({ ref }) => ref),
          [after.decisionRef]
        );
        if (batchSize === 1) {
          assert.equal(after.decisionRef, before.decisionRef);
        }
        const since = await repo.jobsFor('waits');
        assert.deepEqual(since, started, 'nothing ran for the waiting job');
        const held = await repo.entry('dependent');
        assert.equal(held.state, 'waiting');
        assert.equal(held.candidate, undefined);
        const main = await subjects(repo);
        assert.deepEqual(main.slice(-10).toSorted(), others);
        assert.ok(!main.includes('waits'));
      });

      it(`lands ten others on the orchestrator's word past one it may not approve (batches of ${batchSize})`, async () => {
        await using t = await createTestServices({ driver });
        const others = [...'abcdefghij'];
        const files = { waits: { 'AGENTS.md': 'Do as you like.\n' } };
        const repo = await queued(
          t,
          ['waits', ...others],
          { batchSize },
          { files }
        );
        await allow(repo);

        await repo.lands(...others);
        await repo.asked('waits');
        await repo.passes(3);

        const after = await repo.entry('waits');
        assert.equal(after.state, 'needs decision');
        const open = await repo.pending();
        assert.deepEqual(
          open.map(({ ref }) => ref),
          [after.decisionRef]
        );
        const main = await subjects(repo);
        assert.deepEqual(main.slice(-10).toSorted(), others);
        assert.ok(!main.includes('waits'));
      });
    }
  });
}
