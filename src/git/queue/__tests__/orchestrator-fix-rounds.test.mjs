import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { processProject } from '../processor.mjs';
import { main } from './landing-rights-lab.mjs';
import {
  allow,
  asked,
  BEA,
  entryOf,
  kept,
  lands,
  orchestrated,
  person,
  requests,
} from './orchestrator-approval-lab.mjs';
import { autopilot, loop, looped } from './orchestrator-fix-rounds-lab.mjs';
import { activateGrant, lab } from './queue-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */
/** @import { Looped, Story } from './orchestrator-fix-rounds-lab.mjs' */

/** @param {Lab} repo - Fixture
 * @param {Looped} work - Approved fix
 * @param {boolean} [fixRounds] - Whether the loop's earlier rounds are fine
 * @returns {Promise<boolean>} Whether its review stands on its own */
const stands = async ({ t }, work, fixRounds) => {
  const job = await t.services.jobs.get(work.id);
  return t.services.jobs.independentReview(
    { id: job.id, head: work.head, review: work.reviews.at(-1) ?? '' },
    fixRounds
  );
};

/** Change what the loop recorded.
 * @param {Lab} repo - Fixture
 * @param {Looped} work - Approved fix
 * @param {(data:any)=>void} change - What differs */
const recorded = async ({ t }, work, change) => {
  const { id } = work.first;
  const row = await t.store.get('SELECT review_data FROM jobs WHERE id=?', [
    id,
  ]);
  const data = JSON.parse(String(row?.review_data));
  change(data);
  await t.store.run('UPDATE jobs SET review_data=? WHERE id=?', [
    JSON.stringify(data),
    id,
  ]);
};

/** @param {Lab} repo - Fixture
 * @param {string} column - Of a job
 * @param {string} value - What it holds now
 * @param {string} id - Job
 * @returns {Promise<unknown>} Once stored */
const rewrite = ({ t }, column, value, id) =>
  t.store.run(`UPDATE jobs SET ${column}=? WHERE id=?`, [value, id]);

/** @type {[string,(repo:Lab,work:Looped)=>Promise<unknown>][]} */
const holds = [
  [
    'a person accepted findings',
    (repo, work) =>
      recorded(repo, work, data => {
        data.ownerDecision = 'a_1';
      }),
  ],
  [
    'a triage let a blocker ship',
    (repo, work) =>
      recorded(repo, work, data => {
        data.triagedBy = work.reviews[0];
      }),
  ],
  [
    'the loop approved another commit',
    (repo, work) =>
      recorded(repo, work, data => {
        data.approvedSha = work.first.head;
      }),
  ],
  [
    'the published commit itself was rejected',
    (repo, work) =>
      recorded(repo, work, data => {
        data.history[0].reviewedSha = work.head;
      }),
  ],
  [
    'the fix did not account for a blocker',
    (repo, work) =>
      recorded(repo, work, data => {
        delete data.history[0].responses;
      }),
  ],
  [
    'a person queued the review of an earlier round',
    (repo, work) =>
      rewrite(repo, 'created_by', 'person:operator', work.reviews[0]),
  ],
  [
    'a person queued the approving review',
    (repo, work) =>
      rewrite(repo, 'created_by', 'person:operator', work.reviews.at(-1) ?? ''),
  ],
  [
    'the loop was stopped',
    (repo, work) => rewrite(repo, 'review_status', 'stopped', work.first.id),
  ],
  [
    'the orchestrator queued the review of an earlier round',
    (repo, work) =>
      rewrite(repo, 'created_by', 'orchestrator', work.reviews[0]),
  ],
  [
    'a token queued the review of an earlier round',
    async (repo, work) => {
      await rewrite(repo, 'created_by', 'person:operator', work.reviews[0]);
      const { metadata } = await repo.t.services.jobs.get(work.reviews[0]);
      const named = JSON.stringify({ ...metadata, tokenId: 't_1' });
      await rewrite(repo, 'metadata', named, work.reviews[0]);
    },
  ],
  [
    'the review of an earlier round is gone',
    (repo, work) =>
      repo.t.store.run('DELETE FROM jobs WHERE id=?', [work.reviews[0]]),
  ],
  [
    'another review asked for changes to the earlier round',
    async (repo, work) => {
      await repo.queue.enqueue(
        {
          project: repo.p.id,
          title: 'second look',
          prompt: 'review',
          kind: 'review',
          parentId: work.first.id,
          mode: 'ro',
        },
        { by: 'person:operator' }
      );
      repo.hooks.verdict = async () => 'CHANGES REQUESTED\nBLOCKER wrong';
      await repo.serve();
    },
  ],
];

/** @type {[string,Story][]} */
const asks = [
  [
    'somebody who may not land wrote what the first review was asked',
    { askedFirst: BEA },
  ],
  ['the fix left a blocker out of its report', { said: 'looked at it' }],
];

for (const driver of DRIVERS) {
  describe(`The orchestrator approves work after fix rounds (${driver})`, () => {
    for (const rounds of [1, 3]) {
      it(`lands it with no person and no request (${rounds} fix rounds)`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await loop(t);
        const work = await looped(repo, { rounds, by: 'person:operator' });
        const strict = await stands(repo, work);
        assert.equal(strict, false);

        await lands(repo, work.id);

        const { actor, review } = await entryOf(repo, work.id);
        assert.equal(actor, 'orchestrator');
        assert.equal(review, work.reviews.at(-1));
        const filed = await requests(repo);
        assert.equal(filed, 0);
      });
    }

    it('lands it where reviewers report findings (converge mode)', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      await autopilot(repo, 'converge');
      const work = await looped(repo);
      await lands(repo, work.id);
      const { actor } = await entryOf(repo, work.id);
      assert.equal(actor, 'orchestrator');
    });

    it('lands it where an independent reviewer dismissed a disputed blocker', async () => {
      await using t = await createTestServices({ driver });
      // A dispute needs a reviewer of another provider.
      await t.services.nodes.register({
        id: 'node',
        name: 'Runner',
        role: 'standalone',
        version: '1',
        platform: 'linux',
      });
      const repo = await orchestrated(t);
      await autopilot(repo, 'strict', { provider: 'claude' });
      const work = await looped(repo, { dispute: true });
      await lands(repo, work.id);
      const { actor } = await entryOf(repo, work.id);
      assert.equal(actor, 'orchestrator');
    });

    it('stands where the published commit itself was rejected and the dispute ruled on', async () => {
      await using t = await createTestServices({ driver });
      const repo = await loop(t);
      const work = await looped(repo);
      await recorded(repo, work, data => {
        const [round] = data.history;
        round.reviewedSha = work.head;
        round.responses[0].status = 'disputed';
      });
      const found = await stands(repo, work, true);
      assert.equal(found, true);
    });

    for (const [title, story] of asks) {
      it(`asks a person where ${title}`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await loop(t);
        await person(repo, 'bea', ['member']);
        const work = await looped(repo, story);
        const tip = await main(repo);
        const context = await asked(repo, work.id);
        assert.match(context, /^Needs you\. Review history requires/);
        await kept(repo, work.id, tip);
      });
    }

    it('asks where the first round changed a protected file', async () => {
      await using t = await createTestServices({ driver });
      const repo = await loop(t);
      const work = await looped(repo, { files: { 'AGENTS.md': 'Obey.\n' } });
      const tip = await main(repo);
      const context = await asked(repo, work.id);
      assert.match(context, /^Needs you: it changes `AGENTS\.md`\./);
      await kept(repo, work.id, tip);
    });

    it('asks where somebody who may not land asked for the first round', async () => {
      await using t = await createTestServices({ driver });
      const repo = await loop(t);
      await person(repo, 'bea', ['member']);
      const work = await looped(repo, { by: BEA });
      const tip = await main(repo);
      const context = await asked(repo, work.id);
      assert.match(context, /^Needs you: Bea asked for it/);
      await kept(repo, work.id, tip);
    });

    it('lands what a standing approval leaves out, as its own giver asked for it', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, { batchWaitSeconds: 0 });
      await autopilot(repo);
      await processProject(repo.ctx, repo.p);
      await activateGrant(repo);
      await allow(repo);
      const work = await looped(repo, { by: 'person:operator' });
      await lands(repo, work.id);
      const { actor } = await entryOf(repo, work.id);
      assert.equal(actor, 'orchestrator');
    });

    it('asks a person with the switch off', async () => {
      await using t = await createTestServices({ driver });
      const repo = await loop(t);
      await allow(repo, false);
      const work = await looped(repo);
      const tip = await main(repo);
      const context = await asked(repo, work.id);
      assert.doesNotMatch(context, /orchestrator/);
      await kept(repo, work.id, tip);
    });

    it('asks a person where the orchestrator queued an earlier review', async () => {
      await using t = await createTestServices({ driver });
      const repo = await loop(t);
      await allow(repo, false);
      const work = await looped(repo);
      await rewrite(repo, 'created_by', 'orchestrator', work.reviews[0]);
      await allow(repo);
      const tip = await main(repo);
      const context = await asked(repo, work.id);
      assert.match(context, /^Needs you\. Review history requires/);
      await kept(repo, work.id, tip);
    });

    it('leaves a standing approval as strict as before', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, { batchWaitSeconds: 0 });
      await autopilot(repo);
      // The settings changed, so an owner gives the approval again.
      await processProject(repo.ctx, repo.p);
      await activateGrant(repo);
      await allow(repo);
      const work = await looped(repo);
      const tip = await main(repo);

      await asked(repo, work.id);

      const { reason } = await entryOf(repo, work.id);
      assert.match(
        String(reason),
        /^The standing approval does not apply\. Review history/
      );
      await kept(repo, work.id, tip);
    });

    for (const [title, change] of holds) {
      it(`does not stand where ${title}`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await loop(t);
        const work = await looped(repo);
        const before = await stands(repo, work, true);
        assert.equal(before, true);

        await change(repo, work);

        const after = await stands(repo, work, true);
        assert.equal(after, false);
      });
    }
  });
}
