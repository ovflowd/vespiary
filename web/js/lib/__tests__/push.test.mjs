import assert from 'node:assert/strict';
import { it } from 'node:test';

import { api } from '../api.mjs';
import { checkPush, enrollPush, registerPush } from '../push.mjs';
import { signOut } from '../session.mjs';

/** @import {TestContext} from 'node:test' */

/** Browser with a subscription and a visible notification.
 * @param {TestContext} t - Test
 * @returns {any} Registration and spies
 */
function browser(t) {
  const sub = {
    endpoint: 'https://example.invalid/fake',
    toJSON: () => ({ keys: {}, expirationTime: null }),
    unsubscribe: t.mock.fn(async () => true),
  };
  const close = t.mock.fn();
  const reg = {
    scope: 'https://example.invalid/push/',
    active: { state: 'activated' },
    pushManager: {
      subscribe: t.mock.fn(async () => sub),
      getSubscription: async () => sub,
    },
    getNotifications: async () => [{ close }],
    unregister: t.mock.fn(async () => true),
  };
  const register = t.mock.fn(async () => reg);
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { register, getRegistration: async () => reg },
  });
  t.after(() => {
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });
  return { reg, register, sub, close };
}

it('uses the returned registration, only after activation', async t => {
  const { reg, register } = browser(t);
  const worker = new EventTarget();
  reg.active = null;
  reg.installing = Object.assign(worker, { state: 'installing' });
  let ready = false;
  const pending = (async () => {
    const value = await registerPush();
    ready = true;
    return value;
  })();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(register.mock.calls[0].arguments, [
    '/push/worker.js',
    { scope: '/push/', updateViaCache: 'none' },
  ]);
  assert.equal(ready, false);
  reg.active = reg.installing;
  reg.active.state = 'activated';
  worker.dispatchEvent(new Event('statechange'));
  const result = await pending;
  assert.equal(result, reg);
});

it('subscribes in the click and rolls back a refused enrollment', async t => {
  const { reg, sub } = browser(t);
  t.mock.method(api, 'post', async () => {
    throw new Error('cancelled');
  });
  const pending = enrollPush(reg, 'fakeKey', 'Phone');
  assert.deepEqual(reg.pushManager.subscribe.mock.calls[0].arguments, [
    { userVisibleOnly: true, applicationServerKey: 'fakeKey' },
  ]);
  await assert.rejects(pending, /cancelled/);
  assert.equal(sub.unsubscribe.mock.callCount(), 1);
});

it('drops an old key and waits for another click', async t => {
  const { reg, sub } = browser(t);
  reg.pushManager.subscribe.mock.mockImplementation(async () => {
    throw new DOMException('key', 'InvalidStateError');
  });
  await assert.rejects(enrollPush(reg, 'other', 'Phone'), /again/);
  assert.equal(sub.unsubscribe.mock.callCount(), 1);
  assert.equal(reg.pushManager.subscribe.mock.callCount(), 1);
});

for (const mine of [true, false, undefined]) {
  it(`checks ownership on load: ${mine}`, async t => {
    const { sub } = browser(t);
    const post = t.mock.method(api, 'post', async () => {
      if (mine === undefined) {
        throw new Error('offline');
      }
      return { mine };
    });
    await checkPush();
    assert.deepEqual(post.mock.calls[0].arguments, [
      '/notifications/push/check',
      { endpoint: sub.endpoint },
    ]);
    assert.equal(sub.unsubscribe.mock.callCount(), mine === false ? 1 : 0);
  });
}

it('stops locally before logout even when the server is down', async t => {
  const { sub, close } = browser(t);
  t.mock.method(api, 'post', async (/** @type {string} */ path) => {
    assert.equal(path, '/auth/logout');
    assert.equal(sub.unsubscribe.mock.callCount(), 1);
    assert.equal(close.mock.callCount(), 1);
    throw new Error('offline');
  });
  await assert.rejects(signOut(), /offline/);
});

it('unregisters after three seconds when unsubscribe stalls', async t => {
  const { reg, sub, close } = browser(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  sub.unsubscribe.mock.mockImplementation(() => new Promise(() => {}));
  const post = t.mock.method(api, 'post', async () => {
    throw new Error('expired');
  });
  const pending = signOut();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(2999);
  assert.equal(post.mock.callCount(), 0);
  assert.equal(close.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await assert.rejects(pending, /expired/);
  assert.equal(reg.unregister.mock.callCount(), 1);
  assert.equal(post.mock.callCount(), 1);
});

it('rolls back the exact subscription even if a later lookup returns nothing', async t => {
  const { reg, sub } = browser(t);
  reg.pushManager.getSubscription = async () => null;
  t.mock.method(api, 'post', async () => {
    throw new Error('cancelled');
  });
  await assert.rejects(enrollPush(reg, 'fakeKey', 'Phone'), /cancelled/);
  assert.equal(sub.unsubscribe.mock.callCount(), 1);
});
