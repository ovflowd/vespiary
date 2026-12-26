import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { pollLoop } from '../use-poll.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { ResourceOptions } from '../../types.d.ts' */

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

/**
 * Lets time pass in small steps, so a timer set by another one runs too.
 *
 * @param {TestContext} t - The test
 * @param {number} ms - How long, a multiple of 50
 */
const pass = (t, ms) => {
  for (let passed = 0; passed < ms; passed += 50) {
    t.mock.timers.tick(50);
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

let mounts = 0;

/**
 * Mounts one resource, by default listening to `job.queued`, on stand-ins for
 * Preact's hooks and the live stream.
 *
 * @param {TestContext} t - The test
 * @param {(signal: AbortSignal) => Promise<unknown>} loader - Loads the data
 * @param {ResourceOptions} [options] - Its options
 * @returns {Promise<{ state: unknown[], replace: (value: unknown) => void, event: () => void, reopen: () => void, unmount: () => void }>}
 * Its state in the order of its `useState` calls, and what can happen to it;
 * `event` is one `job.queued`
 */
const mountResource = async (t, loader, options) => {
  /** @type {unknown[]} */
  const state = [];
  /** @type {Map<() => void, string[]>} */
  const handlers = new Map();
  /** @type {Set<() => void>} */
  const reopened = new Set();
  /** @type {(void | (() => void))[]} */
  const cleanups = [];
  t.mock.module('preact/hooks', {
    namedExports: {
      useCallback: (/** @type {Function} */ callback) => callback,
      useEffect: (/** @type {() => void | (() => void)} */ effect) =>
        cleanups.push(effect()),
      useRef: (/** @type {unknown} */ current) => ({ current }),
      useMemo: (/** @type {() => unknown} */ factory) => factory(),
      useLayoutEffect: () => {},
      useState: (/** @type {unknown} */ initial) => {
        const index = state.push(initial) - 1;
        return [
          initial,
          (/** @type {unknown} */ value) => (state[index] = value),
        ];
      },
    },
  });
  t.mock.module(new URL('../live.mjs', import.meta.url), {
    namedExports: {
      subscribe: (
        /** @type {string[]} */ events,
        /** @type {() => void} */ listener
      ) => {
        handlers.set(listener, events);
        return () => handlers.delete(listener);
      },
      onReopen: (/** @type {() => void} */ listener) => {
        reopened.add(listener);
        return () => reopened.delete(listener);
      },
    },
  });
  mounts += 1;
  const { useResource } = await import(`../use-resource.mjs?test=${mounts}`);
  const { replace } = useResource(
    loader,
    [],
    options ?? { events: ['job.queued'] }
  );

  return {
    state,
    replace,
    event: () =>
      handlers.forEach((events, handler) => {
        if (events.includes('job.queued')) {
          handler();
        }
      }),
    reopen: () => reopened.forEach(listener => listener()),
    unmount: () => cleanups.forEach(cleanup => cleanup?.()),
  };
};

for (const burst of [1, 4]) {
  it(`renders the in-flight response and coalesces ${burst} live refreshes`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = Promise.withResolvers();
    const next = Promise.withResolvers();
    let loads = 0;
    const loader = t.mock.fn((/** @type {AbortSignal} */ _signal) =>
      loads++ ? next.promise : first.promise
    );
    const { state, event } = await mountResource(t, loader, {
      events: ['job.queued'],
      debounceMs: 1,
    });
    for (let index = 0; index < burst; index++) {
      event();
      t.mock.timers.tick(1);
    }
    assert.equal(loader.mock.callCount(), 1);
    assert.equal(loader.mock.calls[0]?.arguments[0].aborted, false);
    first.resolve('listed');
    await first.promise;
    assert.equal(state[0], 'listed');
    assert.equal(state[2], false);
    assert.equal(loader.mock.callCount(), 2);
    next.resolve('refreshed');
    await next.promise;
    assert.equal(state[0], 'refreshed');
  });
}

describe('live reloads', () => {
  it('reloads every 2 s while events keep coming', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const loader = t.mock.fn(async () => 'data');
    const { event } = await mountResource(t, loader);
    await settle();
    for (let passed = 100; passed <= 10_000; passed += 100) {
      event();
      t.mock.timers.tick(100);
      await settle();
      assert.equal(loader.mock.callCount(), 1 + Math.floor(passed / 2000));
    }
  });

  it('reloads after the quiet time that follows one event', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const loader = t.mock.fn(async () => 'data');
    const { event } = await mountResource(t, loader, {
      events: ['job.failed', 'job.queued'],
    });
    await settle();
    event();
    t.mock.timers.tick(299);
    assert.equal(loader.mock.callCount(), 1);
    t.mock.timers.tick(1);
    assert.equal(loader.mock.callCount(), 2);
  });

  it('reloads once after a reopening, behind a running load', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(Math, 'random', () => 0.9);
    const first = Promise.withResolvers();
    const loader = t.mock.fn((/** @type {AbortSignal} */ _signal) =>
      loader.mock.callCount() ? Promise.resolve('fresh') : first.promise
    );
    const { state, reopen } = await mountResource(t, loader);
    reopen();
    pass(t, 5000);
    assert.equal(loader.mock.callCount(), 1);
    assert.equal(loader.mock.calls[0]?.arguments[0].aborted, false);

    first.resolve('listed');
    await settle();
    pass(t, 5000);
    await settle();
    assert.equal(loader.mock.callCount(), 2);
    assert.equal(state[0], 'fresh');
  });

  it('starts a running load over when a write replaces the data', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const loader = t.mock.fn((/** @type {AbortSignal} */ _signal) =>
      loader.mock.callCount()
        ? Promise.resolve('fresh')
        : Promise.withResolvers().promise
    );
    const { state, replace, event } = await mountResource(t, loader);
    replace('written');
    assert.equal(state[0], 'written');
    assert.equal(loader.mock.calls[0]?.arguments[0].aborted, true);
    await settle();
    assert.equal(loader.mock.callCount(), 2);
    assert.equal(state[0], 'fresh');

    replace('written again');
    await settle();
    assert.equal(loader.mock.callCount(), 2, 'no load was running');

    event();
    pass(t, 1000);
    assert.equal(loader.mock.callCount(), 3, 'events still reload it');
  });

  it('does nothing once unmounted', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const loader = t.mock.fn(async () => 'data');
    const { event, reopen, unmount } = await mountResource(t, loader);
    await settle();
    reopen();
    event();
    unmount();
    reopen();
    event();
    pass(t, 5000);
    assert.equal(loader.mock.callCount(), 1);
  });

  it('leaves a resource without events alone after a reopening', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const loader = t.mock.fn(async () => 'data');
    const { reopen } = await mountResource(t, loader, {});
    await settle();
    reopen();
    pass(t, 5000);
    assert.equal(loader.mock.callCount(), 1);
  });
});
