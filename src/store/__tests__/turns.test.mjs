import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestStore } from '#test/stores.mjs';
import { hold } from '#test/turns.mjs';

import { createFairMutex } from '../utils.mjs';

it('lets timers in between statements that follow one another', async () => {
  const exclusive = createFairMutex(5);
  let turns = 0;
  const timer = setInterval(() => {
    turns++;
  }, 1);

  for (let i = 0; i < 30; i++) {
    await exclusive(async () => hold(2));
  }

  clearInterval(timer);
  assert.ok(turns >= 5, `${turns} turns`);
});

it('keeps the order of statements and their results while it pauses', async () => {
  const exclusive = createFairMutex(0);
  /** @type {number[]} */
  const order = [];
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      exclusive(async () => {
        order.push(i);

        return i;
      })
    )
  );

  assert.deepEqual(order, results);
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b)
  );
});

it('serves a request while a long loop reads the store', async () => {
  await using resources = new AsyncDisposableStack();
  const { store, cleanup } = await createTestStore('sqlite');
  resources.defer(cleanup);
  let done = false;
  let served = false;
  const request = new Promise(resolve => {
    setTimeout(() => {
      served = !done;
      resolve(undefined);
    }, 1);
  });

  const until = performance.now() + 200;
  while (performance.now() < until) {
    await store.get('SELECT 1 AS ok');
  }
  done = true;
  await request;

  assert.ok(served, 'the timer fired before the loop ended');
});
