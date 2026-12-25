import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { lostJob } from '#git/queue/unjudged.mjs';
import { overrideSchema } from '#services/merge-policy.mjs';

import { swarmSchema } from '../sections/agents.mjs';

describe('how long a job may do nothing', () => {
  it('is 45 minutes unless the swarm says otherwise, and never with 0', () => {
    assert.equal(swarmSchema.parse({}).stallTimeoutMin, 45);
    assert.equal(swarmSchema.parse({ stallTimeoutMin: 0 }).stallTimeoutMin, 0);
    for (const stallTimeoutMin of [-1, 1.5, '45', 7 * 24 * 60 + 1]) {
      assert.equal(swarmSchema.safeParse({ stallTimeoutMin }).success, false);
    }
  });

  it('can be set for one project', () => {
    for (const stall of [{ timeoutMin: 0 }, { timeoutMin: 120 }, null]) {
      assert.equal(overrideSchema.safeParse({ stall }).success, true);
    }
    for (const stall of [{ timeoutMin: -1 }, { timeoutMin: 'never' }, {}, 5]) {
      assert.equal(overrideSchema.safeParse({ stall }).success, false);
    }
  });

  it('names a stopped job that way where its work was lost, by its kind or its text', () => {
    const error =
      'stalled: no output and no processor use for 45 min, so Vespiary stopped it. Its log shows where. If it only waited, raise swarm.stallTimeoutMin';
    const expected =
      'The job on build-1 was stopped because it wrote nothing and computed nothing';

    assert.equal(
      lostJob({ state: 'parked', error, failureKind: 'stalled' }, 'build-1'),
      expected
    );
    // A primary from before 0.3.0-rc.8 does not store the kind.
    assert.equal(lostJob({ state: 'parked', error }, 'build-1'), expected);
  });
});
