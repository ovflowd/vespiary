import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { deadlineText, deadlineTone } from '../deadline.mjs';

describe('Deadline', () => {
  it('turns amber within the hour and red within 15 minutes', () => {
    const now = 1_000_000_000;
    const minute = 60_000;
    assert.equal(deadlineTone(now + 3 * 60 * minute, now), 'neutral');
    assert.equal(deadlineTone(now + 40 * minute, now), 'warn');
    assert.equal(deadlineTone(now + 9 * minute, now), 'danger');
    assert.equal(deadlineTone(now - minute, now), 'neutral');
  });

  it('counts in hours up to two days, never "tomorrow" for later today', () => {
    const hour = 60 * 60_000;
    assert.equal(deadlineText(Date.now() + 20 * hour + 60_000), 'in 20 hours');
    assert.equal(deadlineText(Date.now() + 47 * hour), 'in 47 hours');
    assert.equal(
      deadlineText(Date.now() + 9 * 60_000 + 10_000),
      'in 9 minutes'
    );
    assert.equal(deadlineText(Date.now() + 3 * hour + 60_000), 'in 3 hours');
    assert.equal(deadlineText(Date.now() + 72 * hour + 60_000), 'in 3 days');
  });
});
