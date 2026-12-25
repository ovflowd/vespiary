import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createManualClock } from '#test/clock.mjs';

import { createStoreClock, startOfUtcDay } from '../clock.mjs';

describe('clock', () => {
  it("follows the store's clock, not this node's, once synced", async () => {
    const local = createManualClock(1_000_000);
    let storeAhead = 30_000;
    const clock = createStoreClock({
      base: local,
      read: async () => {
        local.advance(10);
        return local.now() + storeAhead;
      },
    });
    assert.equal(clock.now(), 1_000_000);
    const offset = await clock.sync();
    assert.equal(
      offset,
      30_000 + 5,
      'the store answered halfway through the 10 ms round trip'
    );
    assert.equal(clock.now(), local.now() + offset);
    local.advance(500);
    assert.equal(clock.now(), local.now() + offset);
    storeAhead = -2_000;
    await clock.sync();
    assert.equal(clock.now(), local.now() - 2_000 + 5);
  });

  it('finds the start of the UTC day', () => {
    assert.equal(
      startOfUtcDay(Date.UTC(2026, 4, 3, 17, 5)),
      Date.UTC(2026, 4, 3)
    );
  });
});

it('finds the UTC day before the Unix epoch', () => {
  assert.equal(startOfUtcDay(-1), Date.UTC(1969, 11, 31));
});
