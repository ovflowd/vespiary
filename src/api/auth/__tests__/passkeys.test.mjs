import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';

import { createAuthModule } from '../index.mjs';
import { createAuthenticator } from './fixtures/authenticator.mjs';
import { createBrowser } from './fixtures/browser.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { SoftAuthenticator } from './fixtures/authenticator.mjs' */
/** @import { TestBrowser } from './fixtures/browser.mjs' */

/** @type {TestDaemon} */
let d;
/** @type {SoftAuthenticator} */
let owner;
/** @type {TestBrowser} */
let ownerBrowser;

// Every test gets its own daemon, so any one of them can run alone.
async function startFresh() {
  d = await startTestDaemon({ modules: [createAuthModule()] });
  owner = createAuthenticator();
  ownerBrowser = createBrowser(d.url);
}

const stopDaemon = () => d.stop();

/** @param {Response} response */
async function json(response) {
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function newSetupCode() {
  const response = await d.adminFetch('/api/v1/auth/setup-code', {
    method: 'POST',
    body: {},
  });
  return json(response);
}

/**
 * Completes first-run setup: the owner's "laptop" passkey, signed in on
 * `ownerBrowser`.
 */
async function registerOwner() {
  const { body } = await newSetupCode();
  const result = await register(ownerBrowser, owner, {
    label: 'laptop',
    setupCode: body.code,
  });
  assert.equal(result.status, 201, JSON.stringify(result.body));
}

/**
 * @param {TestBrowser} browser
 * @param {SoftAuthenticator} authenticator
 * @param {Record<string, unknown>} body
 * @param {{ origin?: string }} [options]
 */
async function register(browser, authenticator, body, options = {}) {
  const begun = await browser.json('/api/v1/auth/register/options', { body });
  if (begun.status !== 200) {
    return begun;
  }
  const response = authenticator.register(
    begun.body.options,
    options.origin ?? browser.origin
  );
  return browser.json('/api/v1/auth/register/verify', {
    body: { ceremonyId: begun.body.ceremonyId, response },
  });
}

/**
 * @param {TestBrowser} browser
 * @param {SoftAuthenticator} authenticator
 */
async function login(browser, authenticator) {
  const begun = await browser.json('/api/v1/auth/login/options', { body: {} });
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  const response = authenticator.assert(begun.body.options, browser.origin);
  return browser.json('/api/v1/auth/login/verify', {
    body: { ceremonyId: begun.body.ceremonyId, response },
  });
}

describe('first-run setup', () => {
  beforeEach(startFresh);
  afterEach(stopDaemon);

  it('starts with setup open and a setup code from the module', async () => {
    const state = await ownerBrowser.json('/api/v1/auth/state');
    assert.equal(state.status, 200);
    assert.deepEqual(state.body.setup, { completed: false, codeActive: true });
    assert.equal(state.body.authenticated, false);
    assert.equal(state.body.user, null);
  });

  it('refuses registration without a valid setup code', async () => {
    const none = await ownerBrowser.json('/api/v1/auth/register/options', {
      body: { label: 'laptop' },
    });
    assert.equal(none.status, 401);
    const wrong = await ownerBrowser.json('/api/v1/auth/register/options', {
      body: { label: 'laptop', setupCode: 'AAAA-AAAA' },
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.code, 'E_UNAUTHENTICATED');
    const check = await ownerBrowser.json('/api/v1/auth/setup/check', {
      body: { code: 'BBBB-BBBB' },
    });
    assert.equal(check.status, 401);
  });

  it('rejects ceremonies from a foreign origin or without one', async () => {
    const { body } = await newSetupCode();
    const foreign = createBrowser(d.url, { origin: 'https://evil.example' });
    const fromEvil = await foreign.json('/api/v1/auth/register/options', {
      body: { setupCode: body.code },
    });
    assert.equal(fromEvil.status, 403);
    const bare = await ownerBrowser.json('/api/v1/auth/login/options', {
      body: {},
      headers: { origin: '' },
    });
    assert.equal(bare.status, 403);
  });

  it('refuses IP-address origins with a pointer to localhost', async () => {
    const { body } = await newSetupCode();
    const response = await fetch(`${d.url}/api/v1/auth/register/options`, {
      method: 'POST',
      headers: { origin: d.url, 'content-type': 'application/json' },
      body: JSON.stringify({ setupCode: body.code }),
    });
    const result = await json(response);
    assert.equal(result.status, 400);
    assert.match(result.body.error.message, /localhost/);
  });

  it('rejects an attestation signed for another origin, or without user verification', async () => {
    const { body } = await newSetupCode();
    const wrongOrigin = await register(
      ownerBrowser,
      createAuthenticator(),
      { setupCode: body.code },
      { origin: 'https://evil.example' }
    );
    assert.equal(wrongOrigin.status, 400);
    assert.match(wrongOrigin.body.error.message, /origin/i);
    const noUv = await register(
      ownerBrowser,
      createAuthenticator({ userVerification: false }),
      {
        setupCode: body.code,
      }
    );
    assert.equal(noUv.status, 400);
    assert.match(noUv.body.error.message, /verif/i);
    const passkeys = await d.services.webSessions.listCredentials();
    assert.equal(passkeys.length, 0);
  });

  it('registers the first passkey with the setup code, signs in and closes setup', async () => {
    const { body } = await newSetupCode();
    const options = await ownerBrowser.json('/api/v1/auth/register/options', {
      body: {
        label: 'laptop',
        setupCode: body.code.toLowerCase().replace('-', ''),
      },
    });
    assert.equal(options.status, 200);
    assert.equal(options.body.options.rp.id, 'localhost');
    assert.equal(
      options.body.options.authenticatorSelection.residentKey,
      'required'
    );
    assert.equal(
      options.body.options.authenticatorSelection.userVerification,
      'required'
    );
    const response = owner.register(options.body.options, ownerBrowser.origin);
    const verified = await ownerBrowser.json('/api/v1/auth/register/verify', {
      body: { ceremonyId: options.body.ceremonyId, response },
    });
    assert.equal(verified.status, 201, JSON.stringify(verified.body));
    assert.equal(verified.body.signedIn, true);
    assert.equal(verified.body.passkey.label, 'laptop');

    const cookie = ownerBrowser.setCookies.at(-1) ?? '';
    assert.match(cookie, /^vsp_session=/);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
    assert.match(cookie, /Path=\//);
    assert.match(cookie, /Max-Age=604800/);

    const state = await ownerBrowser.json('/api/v1/auth/state');
    assert.equal(state.body.setup.completed, true);
    assert.equal(state.body.authenticated, true);
    assert.equal(state.body.user.actor, 'passkey:laptop');

    const replay = await ownerBrowser.json('/api/v1/auth/register/verify', {
      body: { ceremonyId: options.body.ceremonyId, response },
    });
    assert.equal(replay.status, 400);

    const audit = await d.services.audit.list({ action: 'auth.passkey.add' });
    assert.equal(audit.length, 1);
  });

  it('keeps setup closed afterwards', async () => {
    await registerOwner();
    const again = await newSetupCode();
    assert.equal(again.status, 409);
    const stranger = createBrowser(d.url);
    const options = await stranger.json('/api/v1/auth/register/options', {
      body: { setupCode: 'ABCD-EFGH' },
    });
    assert.equal(options.status, 409);
    const anonymous = await stranger.json('/api/v1/auth/register/options', {
      body: {},
    });
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.body.error.message, /invite/);
  });
});

describe('sign-in', () => {
  beforeEach(async () => {
    await startFresh();
    await registerOwner();
  });
  afterEach(stopDaemon);

  it('signs in with a registered passkey and tracks the counter', async () => {
    const browser = createBrowser(d.url);
    const result = await login(browser, owner);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.passkey.label, 'laptop');
    const status = await browser.fetch('/api/v1/status');
    assert.equal(status.status, 200);
    await status.body?.cancel();
    const stored = await d.services.webSessions.getCredential(owner.id);
    assert.ok(stored && stored.counter >= 2);
    assert.ok(stored.lastUsedAt);
  });

  it('refuses a cloned authenticator whose counter went backwards', async () => {
    await login(createBrowser(d.url), owner);
    await login(createBrowser(d.url), owner);
    owner.rewind();
    owner.rewind();
    const browser = createBrowser(d.url);
    const result = await login(browser, owner);
    assert.equal(result.status, 401);
    assert.equal(browser.jar.size, 0);
  });

  it('refuses unknown passkeys and reused challenges', async () => {
    const browser = createBrowser(d.url);
    const unknown = await login(browser, createAuthenticator());
    assert.equal(unknown.status, 401);
    const begun = await browser.json('/api/v1/auth/login/options', {
      body: {},
    });
    const response = owner.assert(begun.body.options, browser.origin);
    const first = await browser.json('/api/v1/auth/login/verify', {
      body: { ceremonyId: begun.body.ceremonyId, response },
    });
    assert.equal(first.status, 200);
    const second = await browser.json('/api/v1/auth/login/verify', {
      body: { ceremonyId: begun.body.ceremonyId, response },
    });
    assert.equal(second.status, 400);
  });

  it('replaces an existing session cookie on sign-in', async () => {
    const browser = createBrowser(d.url);
    await login(browser, owner);
    const first = browser.jar.get('vsp_session');
    await login(browser, owner);
    const second = browser.jar.get('vsp_session');
    assert.notEqual(first, second);
    const sessions = await d.services.webSessions.list();
    const hashes = sessions.map(session => session.idHash);
    assert.equal(new Set(hashes).size, hashes.length);
    const stale = await fetch(`${browser.base}/api/v1/status`, {
      headers: { cookie: `vsp_session=${first}` },
    });
    assert.equal(stale.status, 401);
    await stale.body?.cancel();
  });
});

describe('more passkeys', () => {
  beforeEach(async () => {
    await startFresh();
    await registerOwner();
  });
  afterEach(stopDaemon);

  it('adds a passkey from a signed-in session without a new session', async () => {
    const cookiesBefore = ownerBrowser.setCookies.length;
    const result = await register(ownerBrowser, createAuthenticator(), {
      label: 'phone',
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.signedIn, false);
    assert.equal(ownerBrowser.setCookies.length, cookiesBefore);
  });

  it('registers through a one-time invite link created over the CLI socket', async () => {
    const invited = await d.adminFetch('/api/v1/auth/invites', {
      method: 'POST',
      body: { label: 'tablet', ttlHours: 2 },
    });
    const created = await json(invited);
    assert.equal(created.status, 201);
    assert.match(
      created.body.url,
      /^http:\/\/localhost:\d+\/#\/invite\/[\w-]+$/
    );
    const invites = await d.adminFetch('/api/v1/auth/invites');
    const listed = await json(invites);
    assert.equal(listed.body.invites.length, 1);

    const guest = createBrowser(d.url);
    const check = await guest.json('/api/v1/auth/invites/check', {
      body: { code: created.body.code },
    });
    assert.equal(check.status, 200);
    assert.equal(check.body.label, 'tablet');
    const result = await register(guest, createAuthenticator(), {
      invite: created.body.code,
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.passkey.label, 'tablet');
    assert.equal(result.body.signedIn, true);
    const reuse = await register(createBrowser(d.url), createAuthenticator(), {
      invite: created.body.code,
    });
    assert.equal(reuse.status, 401);
  });

  it('lists passkeys and refuses to remove the last one from the web', async () => {
    await register(ownerBrowser, createAuthenticator(), { label: 'phone' });
    const listed = await ownerBrowser.json('/api/v1/auth/passkeys');
    assert.equal(listed.status, 200);
    const labels = listed.body.passkeys
      .map((/** @type {any} */ passkey) => passkey.label)
      .toSorted();
    assert.deepEqual(labels, ['laptop', 'phone']);
    assert.equal(
      listed.body.passkeys.find((/** @type {any} */ passkey) => passkey.current)
        .label,
      'laptop'
    );
    assert.equal('publicKey' in listed.body.passkeys[0], false);

    for (const passkey of listed.body.passkeys.filter(
      (/** @type {any} */ item) => !item.current
    )) {
      const removed = await ownerBrowser.fetch(
        `/api/v1/auth/passkeys/${encodeURIComponent(passkey.id)}`,
        {
          method: 'DELETE',
        }
      );
      assert.equal(removed.status, 204);
    }
    const last = await ownerBrowser.json(
      `/api/v1/auth/passkeys/${encodeURIComponent(owner.id)}`,
      {
        method: 'DELETE',
      }
    );
    assert.equal(last.status, 409);
  });
});

describe('sessions', () => {
  beforeEach(async () => {
    await startFresh();
    await registerOwner();
  });
  afterEach(stopDaemon);

  it('lists sessions, revokes one, and logs out', async () => {
    const other = createBrowser(d.url);
    await login(other, owner);
    const listed = await ownerBrowser.json('/api/v1/auth/sessions');
    assert.equal(listed.status, 200);
    const current = listed.body.sessions.filter(
      (/** @type {any} */ session) => session.current
    );
    assert.equal(current.length, 1);
    const otherHash = listed.body.sessions.find(
      (/** @type {any} */ session) => !session.current
    ).id;
    const revoked = await ownerBrowser.fetch(
      `/api/v1/auth/sessions/${otherHash}`,
      { method: 'DELETE' }
    );
    assert.equal(revoked.status, 204);

    const logout = await other.fetch('/api/v1/auth/logout', { method: 'POST' });
    assert.equal(logout.status, 204);
    assert.equal(other.jar.size, 0);
  });

  it('expires sessions and reports the browser as signed out', async () => {
    const browser = createBrowser(d.url);
    const session = await d.services.webSessions.create({
      credentialId: owner.id,
      ttlMs: 0,
    });
    browser.jar.set('vsp_session', session.sessionId);

    const state = await browser.json('/api/v1/auth/state');
    assert.equal(state.body.authenticated, false);
    const status = await browser.fetch('/api/v1/status');
    assert.equal(status.status, 401);
    await status.body?.cancel();
  });

  it('requires the dashboard origin for cookie-authenticated changes', async () => {
    const cross = await ownerBrowser.json('/api/v1/auth/sessions/revoke-all', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(cross.status, 403);
  });

  it('revokes every session at once', async () => {
    const browser = createBrowser(d.url);
    await login(browser, owner);
    const result = await ownerBrowser.json('/api/v1/auth/sessions/revoke-all', {
      method: 'POST',
    });
    assert.equal(result.status, 200);
    assert.ok(result.body.revoked >= 2);
    const afterwards = await browser.fetch('/api/v1/status');
    assert.equal(afterwards.status, 401);
    await afterwards.body?.cancel();
    const own = await ownerBrowser.json('/api/v1/auth/state');
    assert.equal(own.body.authenticated, false);
  });

  it('lets the CLI socket remove the last passkey', async () => {
    const removed = await d.adminFetch(
      `/api/v1/auth/passkeys/${encodeURIComponent(owner.id)}`,
      { method: 'DELETE' }
    );
    assert.equal(removed.status, 204);
    const passkeys = await d.services.webSessions.listCredentials();
    assert.equal(passkeys.length, 0);
  });

  it('keeps the admin views closed to anonymous callers and observers', async () => {
    const anonymous = await createBrowser(d.url).json('/api/v1/auth/passkeys');
    assert.equal(anonymous.status, 401);
    const { token } = await d.services.tokens.create({
      label: 'viewer',
      role: 'observer',
    });
    const observer = await d.httpFetch('/api/v1/auth/sessions', { token });
    assert.equal(observer.status, 403);
    await observer.body?.cancel();
  });
});
