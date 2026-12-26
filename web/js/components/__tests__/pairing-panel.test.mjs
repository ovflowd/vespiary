import assert from 'node:assert/strict';
import { it } from 'node:test';

import { api } from '../../lib/api.mjs';
import { PAIRING_POLL_MS } from '../../lib/constants.mjs';

/**
 * Lets answered requests be handled.
 *
 * @returns {Promise<void>}
 */
const settle = async () => {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
};

it('polls in one loop when the status changes while it asks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {((event: any) => void)[]} */
  const listeners = [];
  t.mock.module(new URL('../../lib/live.mjs', import.meta.url), {
    namedExports: {
      onReopen: () => () => {},
      subscribe: (
        /** @type {string} */ _event,
        /** @type {(event: any) => void} */ listener
      ) => listeners.push(listener),
    },
  });
  const { followPairing } = await import('../channels/pairing-panel.mjs');
  const paired = Promise.withResolvers();
  t.mock.method(api, 'post', () => paired.promise);
  const poll = t.mock.method(api, 'get', async () => ({ svg: '<svg />' }));
  const controller = new AbortController();
  followPairing({
    channelId: 'team',
    signal: controller.signal,
    show: () => {},
    fail: assert.ifError,
  });
  /**
   * The QR code of the open request changes the channel's status.
   * @returns {void} No return value.
   */
  const changed = () =>
    listeners[0]({
      data: { channelId: 'team', status: 'needs_pairing' },
    });

  changed();
  await settle();
  paired.resolve({ svg: '<svg />' });
  await settle();
  assert.equal(poll.mock.callCount(), 1);
  t.mock.timers.tick(PAIRING_POLL_MS);
  await settle();
  assert.equal(poll.mock.callCount(), 2);

  changed();
  changed();
  await settle();
  assert.equal(poll.mock.callCount(), 4);
  t.mock.timers.tick(PAIRING_POLL_MS);
  await settle();
  assert.equal(poll.mock.callCount(), 5);

  controller.abort();
  t.mock.timers.tick(PAIRING_POLL_MS);
  assert.equal(poll.mock.callCount(), 5);
});
