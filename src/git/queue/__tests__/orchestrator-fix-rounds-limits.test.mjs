import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { reviewDecisionReason } from '../grant-reviews.mjs';
import { policyFor } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import { holdGranted } from '../standing-grant.mjs';
import { readLane } from '../state.mjs';
import { allow, BEA, person } from './orchestrator-approval-lab.mjs';
import { autopilot, loop, looped } from './orchestrator-fix-rounds-lab.mjs';
import { activateGrant, lab } from './queue-lab.mjs';

/** @import { Entry, Lane } from '../types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

/** @param {Lab} repo - Fixture
 * @param {...string} ids - Queued jobs
 * @returns {Promise<{lane:Lane,entries:Entry[]}>} The queue and their entries */
const queued = async ({ ctx, p }, ...ids) => {
  const lane = await readLane(ctx, p);
  const entries = ids.map(id => {
    const found = lane.entries.find(entry => entry.id === id);
    assert.ok(found);
    return found;
  });
  return { lane, entries };
};

for (const driver of DRIVERS) {
  describe(`Where fix rounds still ask (${driver})`, () => {
    it('accepts them for the entry, not for what it repairs', async () => {
      await using t = await createTestServices({ driver });
      const repo = await loop(t);
      await allow(repo, false);
      const other = await looped(repo, { rounds: 0 });
      const fixed = await looped(repo);
      const { lane, entries } = await queued(repo, fixed.id, other.id);
      const [original, plain] = entries;
      const repair = {
        ...plain,
        gate: { of: fixed.id, chain: [fixed.id], attempts: 0 },
      };

      const itself = await reviewDecisionReason(repo.ctx, lane, original, true);
      const repaired = await reviewDecisionReason(repo.ctx, lane, repair, true);

      assert.equal(itself, undefined);
      assert.match(String(repaired?.reason), /^Review history requires/);
    });

    it('stays strict for a standing approval in a batch with the orchestrator', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, { batchWaitSeconds: 0 });
      await autopilot(repo);
      await processProject(repo.ctx, repo.p);
      await activateGrant(repo);
      await allow(repo);
      await person(repo, 'bea', ['member']);
      const other = await looped(repo, { rounds: 0 });
      // The orchestrator leaves work that Bea asked for to the standing approval.
      const fixed = await looped(repo, { by: BEA });
      const { lane, entries } = await queued(repo, fixed.id, other.id);
      const [first, second] = entries;
      first.actor = 'person:operator';
      first.batch = { ids: [first.id, second.id], opened: t.clock.now() };
      second.actor = 'orchestrator';
      second.leader = first.id;
      const project = await t.services.projects.get(repo.p.id);
      const policy = await policyFor(repo.ctx, project);

      const held = await holdGranted(
        repo.ctx,
        project,
        { lane, entry: first },
        policy
      );

      assert.equal(held, true);
      assert.match(
        String(first.reason),
        /^The standing approval does not apply\. Review history/
      );
    });
  });
}
