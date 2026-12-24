import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { debounced } from '../debounce.mjs';

describe('debounced', () => {
  it('runs once after the quiet time that follows the last call', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const run = t.mock.fn();
    const { call } = debounced(run, { quietMs: 300, maxMs: 2000 });

    call();
    t.mock.timers.tick(200);
    call();
    t.mock.timers.tick(299);
    assert.equal(run.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(run.mock.callCount(), 1);
    t.mock.timers.tick(10_000);
    assert.equal(run.mock.callCount(), 1);
  });

  it('runs at the latest `maxMs` after the first call, and waits again', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    /** @type {number[]} */
    const runs = [];
    let now = 0;
    const { call } = debounced(() => runs.push(now), {
      quietMs: 300,
      maxMs: 2000,
    });

    while (now < 5000) {
      call();
      now += 100;
      t.mock.timers.tick(100);
    }
    assert.deepEqual(runs, [2000, 4000]);

    now = 5200;
    t.mock.timers.tick(200);
    assert.deepEqual(runs, [2000, 4000, 5200], 'the last calls still count');
  });

  it('drops a waiting run on cancel and can be called again', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const run = t.mock.fn();
    const { call, cancel } = debounced(run, { quietMs: 300, maxMs: 2000 });

    call();
    cancel();
    t.mock.timers.tick(10_000);
    assert.equal(run.mock.callCount(), 0);

    call();
    t.mock.timers.tick(300);
    assert.equal(run.mock.callCount(), 1);
  });
});
