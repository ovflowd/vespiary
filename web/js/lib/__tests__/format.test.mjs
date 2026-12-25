import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ago, attemptLabel, dateTime, percentOf } from '../format.mjs';

describe('attemptLabel', () => {
  it('says nothing before an attempt failed', () => {
    assert.equal(
      attemptLabel({ state: 'running', attempts: 0, maxAttempts: 3 }),
      null
    );
    assert.equal(
      attemptLabel({ state: 'parked', attempts: 0, maxAttempts: 3 }),
      null
    );
  });

  it('a running, queued or finished job is on the attempt after the failed ones', () => {
    for (const state of ['leased', 'running', 'queued', 'succeeded']) {
      assert.equal(
        attemptLabel({ state, attempts: 1, maxAttempts: 3 }),
        'attempt 2 of 3',
        state
      );
    }
  });

  it('a job parked after its last attempt never shows more attempts than allowed', () => {
    assert.equal(
      attemptLabel({ state: 'parked', attempts: 1, maxAttempts: 1 }),
      '1 of 1 attempts failed'
    );
    assert.equal(
      attemptLabel({ state: 'failed', attempts: 2, maxAttempts: 3 }),
      '2 of 3 attempts failed'
    );
    assert.equal(
      attemptLabel({ state: 'cancelled', attempts: 1, maxAttempts: 3 }),
      '1 of 3 attempts failed'
    );
  });
});

describe('percentOf', () => {
  it('is the share of the whole, not of the largest part', () => {
    assert.equal(percentOf(50, 200), 25);
    assert.equal(percentOf(200, 200), 100);
  });

  it('is 0 for an empty whole and stays within 0..100', () => {
    assert.equal(percentOf(5, 0), 0);
    assert.equal(percentOf(300, 200), 100);
    assert.equal(percentOf(-1, 200), 0);
  });
});

it('formats the Unix epoch in relative and exact dates', () => {
  assert.match(ago(0), /ago/);
  assert.equal(dateTime(0), dateTime(1));
});
