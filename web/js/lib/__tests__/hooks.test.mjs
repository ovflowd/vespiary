import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { pollLoop } from '../hooks.mjs';

/**
 * Lets pending promise callbacks run.
 *
 * @returns {Promise<void>}
 */
const settle = async () => {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
};

describe('pollLoop', () => {
  it('waits for each run to end before timing the next', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      /** @type {(() => void)[]} */
      const pending = [];
      let runs = 0;
      const controller = new AbortController();
      pollLoop(
        () => {
          runs += 1;
          return new Promise(resolve => pending.push(() => resolve(true)));
        },
        100,
        controller.signal
      );

      mock.timers.tick(100);
      assert.equal(runs, 1);
      mock.timers.tick(1000);
      assert.equal(runs, 1, 'no second run while the first is in flight');

      pending.shift()?.();
      await settle();
      mock.timers.tick(100);
      assert.equal(runs, 2);
      controller.abort();
    } finally {
      mock.timers.reset();
    }
  });

  it('stops when the step returns false, throws, or the signal aborts', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      for (const step of [
        async () => false,
        async () => {
          throw new Error('down');
        },
      ]) {
        const run = mock.fn(step);
        pollLoop(run, 100, new AbortController().signal);
        mock.timers.tick(100);
        await settle();
        mock.timers.tick(500);
        assert.equal(run.mock.callCount(), 1);
      }

      const controller = new AbortController();
      const run = mock.fn(async () => true);
      pollLoop(run, 100, controller.signal);
      controller.abort();
      mock.timers.tick(500);
      assert.equal(run.mock.callCount(), 0);
    } finally {
      mock.timers.reset();
    }
  });
});
