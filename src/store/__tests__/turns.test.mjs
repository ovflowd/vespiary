import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestStore } from '#test/stores.mjs';

import { createMutex } from '../mutex.mjs';

it('keeps the order of statements and their results', async () => {
  const exclusive = createMutex();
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
