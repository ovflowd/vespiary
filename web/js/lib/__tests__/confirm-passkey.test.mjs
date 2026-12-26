import assert from 'node:assert/strict';
import { beforeEach, it, mock } from 'node:test';

/** @import { TestContext } from 'node:test' */

const browser = await import('@simplewebauthn/browser');
mock.module('@simplewebauthn/browser', {
  namedExports: {
    ...browser,
    startAuthentication: async () => ({ id: 'key' }),
  },
});
const { authState, confirmPasskey, signIn } = await import('../session.mjs');

/** @type {{ path: string, body: any }[]} */
let sent = [];
/** Whether the session is still there. */
let live = true;

beforeEach(t => {
  sent = [];
  live = true;
  authState.value = null;
  /** @type {TestContext} */ (t).mock.method(
    globalThis,
    'fetch',
    async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      const path = url.replace('/api/v1', '');
      const body = init.body ? JSON.parse(String(init.body)) : null;
      sent.push({ path, body });

      if (path === '/auth/state') {
        return Response.json({ authenticated: live, user: null });
      }

      return live
        ? Response.json({ ceremonyId: 'c', options: {} })
        : Response.json(
            { error: { code: 'E_UNAUTHENTICATED', message: 'ended' } },
            { status: 401 }
          );
    }
  );
});

it('confirms in this session, and signs in without a word of it', async () => {
  await confirmPasskey();
  assert.deepEqual(sent, [
    { path: '/auth/login/options', body: { confirm: true } },
    {
      path: '/auth/login/verify',
      body: { ceremonyId: 'c', response: { id: 'key' }, confirm: true },
    },
  ]);

  sent = [];
  await signIn();
  // A version from before `confirm` refuses a body that has it.
  assert.deepEqual(sent.slice(0, 2), [
    { path: '/auth/login/options', body: {} },
    {
      path: '/auth/login/verify',
      body: { ceremonyId: 'c', response: { id: 'key' } },
    },
  ]);
});

it('notices a session that ended while it asked', async () => {
  live = false;
  await assert.rejects(confirmPasskey(), { status: 401 });
  assert.equal(sent.at(-1)?.path, '/auth/state');
  assert.equal(authState.value?.authenticated, false);
});
