import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

const titles = {
  approval: 'An approval waits for you',
  request: 'A question waits for you',
  'job-failed': 'A job failed',
  job: 'A job needs attention',
  'job-finished': 'A job finished',
  ci: 'Required checks failed',
  security: 'A security notice',
  update: 'Updates are available',
  account: 'An account needs attention',
  node: 'A machine needs attention',
  usage: 'A usage limit needs attention',
  terms: 'Terms need a review',
  store: 'Storage needs attention',
  doctor: 'A check found a problem',
  alert: 'Something needs attention',
  activity: 'There is news in Vespiary',
  test: 'Notifications are on for this browser',
};

/** Run the isolated script with only the worker features it needs.
 * @returns {Promise<Record<string,Function>>} Listeners
 */
async function worker() {
  const script = await readFile(
    new URL('../../push/worker.js', import.meta.url),
    'utf8'
  );
  /** @type {Record<string,Function>} */
  const listeners = {};
  /** @type {unknown[]} */
  const calls = [];
  const self = {
    addEventListener(
      /** @type {string} */ name,
      /** @type {Function} */ listener
    ) {
      listeners[name] = listener;
    },
    registration: {
      /** @param {...unknown} args - Notification arguments
       * @returns {Promise<unknown[]>} Captured calls */
      showNotification: async (...args) => {
        calls.push(args);
        return calls;
      },
    },
    clients: { openWindow: async (/** @type {string} */ url) => url },
  };
  runInNewContext(script, self);
  assert.deepEqual(Object.keys(listeners).toSorted(), [
    'notificationclick',
    'push',
  ]);
  return listeners;
}

for (const [kind, title] of Object.entries({
  ...titles,
  unknown: titles.activity,
  constructor: titles.activity,
  broken: titles.activity,
  empty: titles.activity,
})) {
  it(`shows one fixed notification for ${kind}`, async t => {
    const listeners = await worker();
    const more = kind === 'approval';
    const waitUntil = t.mock.fn();
    listeners.push({
      waitUntil,
      data:
        kind === 'empty'
          ? null
          : {
              json: () =>
                kind === 'broken'
                  ? JSON.parse('{')
                  : { kind, more, title: 'private' },
            },
    });
    assert.equal(waitUntil.mock.callCount(), 1);
    const result = await waitUntil.mock.calls[0].arguments[0];
    const tag = Object.hasOwn(titles, kind) ? kind : 'activity';
    assert.deepEqual(structuredClone(result), [
      [
        title,
        {
          tag,
          renotify: true,
          ...(more && { body: 'Other news is waiting too.' }),
        },
      ],
    ]);
    const close = t.mock.fn();
    listeners.notificationclick({ notification: { close, tag }, waitUntil });
    assert.equal(close.mock.callCount(), 1);
    const url = await waitUntil.mock.calls[1].arguments[0];
    assert.equal(url, more ? '/#/approvals' : '/');
  });
}
