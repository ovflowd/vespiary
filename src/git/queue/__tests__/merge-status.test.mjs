import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { lanes } from '../merge.mjs';
import { readLane } from '../state.mjs';
import { lab } from './queue-lab.mjs';

/** Queue and review settings, whether each kind of approved work joins by
 * itself, and what the queue page says.
 * @type {[string, object, object, {autopilot:boolean,manual:boolean,shown:boolean}][]} */
const switches = [
  ['nothing set', {}, {}, { autopilot: true, manual: false, shown: true }],
  [
    'on',
    { queueReviewedWork: true },
    {},
    { autopilot: true, manual: true, shown: true },
  ],
  [
    'off',
    { queueReviewedWork: false },
    {},
    { autopilot: false, manual: false, shown: false },
  ],
  [
    'on while autopilot does not ask',
    { queueReviewedWork: true },
    { autoQueue: false },
    { autopilot: true, manual: true, shown: false },
  ],
  [
    'no autopilot',
    {},
    { enabled: false },
    { autopilot: true, manual: false, shown: false },
  ],
  [
    'on without autopilot',
    { queueReviewedWork: true },
    { enabled: false, autoQueue: false },
    { autopilot: true, manual: true, shown: true },
  ],
];

for (const [name, mergeQueue, review, expected] of switches) {
  it(`shows whether approved work joins by itself: ${name}`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { approvalMode: 'per-entry' });
    const project = await t.services.projects.update(repo.p.id, {
      providerOverrides: {
        mergeQueue: { enabled: true, ...mergeQueue },
        review: { enabled: true, ...review },
      },
    });
    for (const autopilot of [true, false]) {
      const read = readLane(repo.ctx, project, undefined, { autopilot });
      if (expected[autopilot ? 'autopilot' : 'manual']) {
        await read;
      } else {
        await assert.rejects(read, /automatic enrollment/);
      }
    }
    const [lane] = await lanes(repo.ctx);
    assert.equal(lane.automatic, expected.shown);
  });
}

it('offers automatic queuing on every served branch', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { approvalMode: 'per-entry' });
  await t.services.projects.update(repo.p.id, {
    providerOverrides: {
      mergeQueue: { enabled: true, baseBranches: ['main', 'next'] },
    },
  });
  const [first, second] = await lanes(repo.ctx);
  assert.equal(typeof first.automatic, 'boolean');
  assert.equal(typeof second.automatic, 'boolean');
});
