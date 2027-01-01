import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createUpgradedServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { fileDecision } from '../landing-decision.mjs';
import { entry, openRequests, passes, queued } from './landing-rights-lab.mjs';

for (const driver of DRIVERS) {
  it(`asks the host about required checks before it files a landing decision (${driver})`, async () => {
    await using t = await createUpgradedServices({ driver });
    const repo = await queued(t, ['one'], {
      approvalMode: 'per-entry',
      waitForRequiredCI: true,
    });
    await passes(repo, 12);
    const [request] = await openRequests(repo);
    await t.services.approvals.cancel(request.id, { by: 'merge-queue' });
    const { id, candidate = '' } = await entry(repo);
    /** @type {boolean[]} */
    const asked = [];
    repo.ctx.requiredChecks = async () => async () => {
      asked.push(t.store.inTx());
      return true;
    };

    const filed = await fileDecision(
      repo.ctx,
      {
        title: 'Land it',
        context: 'All good.',
        options: [
          {
            label: 'Land tested commit',
            consequence: 'Lands.',
            action: { type: 'land', workItem: id, sha: candidate },
          },
          { label: 'Keep parked', consequence: 'Waits.' },
        ],
        work_ref: id,
        expires_in: 3600,
        default: 'Keep parked',
      },
      { by: `job:${id}` }
    );

    assert.deepEqual(asked, [false]);
    assert.equal(filed.state, 'pending');
  });
}
