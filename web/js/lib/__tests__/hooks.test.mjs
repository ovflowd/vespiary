import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { pollLoop } from '../use-poll.mjs';

/** @import { TestContext } from 'node:test' */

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

/**
 * Loads the hooks with a component that renders once, and live events the test
 * sends.
 *
 * @param {TestContext} t - The test
 * @param {string} name - Makes the module fresh for this test
 * @returns {Promise<{ useResource: any, state: unknown[], handlers: (() => void)[] }>}
 * The hook, the state it set and its live event handlers
 */
const loadHooks = async (t, name) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {unknown[]} */
  const state = [];
  /** @type {(() => void)[]} */
  const handlers = [];
  t.mock.module('preact/hooks', {
    namedExports: {
      useCallback: (/** @type {Function} */ callback) => callback,
      useEffect: (/** @type {() => void} */ effect) => effect(),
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
        /** @type {string[]} */ _events,
        /** @type {() => void} */ listener
      ) => {
        handlers.push(listener);
        return () => handlers.pop();
      },
    },
  });
  const { useResource } = await import(`../use-resource.mjs?test=${name}`);
  return { useResource, state, handlers };
};

it('keeps refreshing after a replaced value interrupts a load', async t => {
  const { useResource, state, handlers } = await loadHooks(t, 'replace');
  const loader = t.mock.fn(async () => 'listed');
  const { replace } = useResource(loader, [], {
    events: ['ci.updated'],
    debounceMs: 1,
  });
  replace('saved');
  await settle();
  assert.equal(state[0], 'saved');
  handlers[0]?.();
  t.mock.timers.tick(1);
  await settle();
  assert.equal(loader.mock.callCount(), 2);
  assert.equal(state[0], 'listed');
});

for (const burst of [1, 4]) {
  it(`renders the in-flight response and coalesces ${burst} live refreshes`, async t => {
    const { useResource, state, handlers } = await loadHooks(t, String(burst));
    const first = Promise.withResolvers();
    const next = Promise.withResolvers();
    let loads = 0;
    const loader = t.mock.fn((/** @type {AbortSignal} */ _signal) =>
      loads++ ? next.promise : first.promise
    );
    useResource(loader, [], { events: ['job.queued'], debounceMs: 1 });
    for (let index = 0; index < burst; index++) {
      handlers[0]?.();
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
