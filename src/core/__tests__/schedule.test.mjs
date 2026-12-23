import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { every, stopTimers } from '../schedule.mjs';

describe('stopping a timer', () => {
  it('waits for the run under way and starts no other', async () => {
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    let runs = 0;
    let ended = false;
    const timer = every(
      1,
      async () => {
        runs += 1;
        started.resolve(undefined);
        await gate.promise;
        ended = true;
      },
      () => {}
    );
    await started.promise;
    // Later ticks skip a run under way and must not hide it from the stop.
    await new Promise(resolve => setTimeout(resolve, 10));
    const stopped = stopTimers([timer, undefined]);
    setTimeout(() => gate.resolve(undefined), 10);
    await stopped;
    assert.equal(ended, true);
    assert.equal(runs, 1);
  });

  it('returns at once when nothing runs', async () => {
    await stopTimers([
      every(
        60_000,
        async () => {},
        () => {}
      ),
    ]);
  });
});
