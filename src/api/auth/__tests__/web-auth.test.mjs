import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { SESSION_COOKIE, SESSION_COOKIE_INSECURE } from '#api/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { testSession, webHeaders } from './session-case.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {string} */
let cookie;
/** @type {Record<string, string>} The cookie and the page's key */
let signed;
before(async () => {
  d = await startTestDaemon({ env: { VESPIARY_TRUST_PROXY: 'loopback' } });
  const owner = await d.services.people.create({
    name: 'Owner',
    roles: ['owner'],
  });
  const session = await testSession(d.services, {
    credentialId: 'cred',
    personId: owner.id,
    userLabel: 'laptop',
  });
  signed = session.headers;
  cookie = session.headers.cookie;
});
after(() => d.stop());

describe('passkey session cookies', () => {
  it('authenticate reads as admin', async () => {
    const response = await d.httpFetch('/api/v1/tokens', {
      headers: signed,
    });
    assert.equal(response.status, 200);
    await response.body?.cancel();
  });

  it('accept only the cookie for the request protocol', async () => {
    const secure = cookie.replace(SESSION_COOKIE_INSECURE, SESSION_COOKIE);
    for (const [protocol, valid, wrong] of [
      ['http', cookie, secure],
      ['https', secure, cookie],
    ]) {
      for (const value of [valid, wrong]) {
        const response = await d.httpFetch('/api/v1/projects', {
          headers: { ...signed, cookie: value, 'x-forwarded-proto': protocol },
        });
        assert.equal(response.status, value === valid ? 200 : 401);
        if (value === valid) {
          assert.equal(response.headers.get('cache-control'), 'no-store');
        }
        await response.body?.cancel();
      }
    }
  });

  it('never stand in for a bad or empty Authorization header', async () => {
    for (const authorization of ['', 'Bearer', 'Bearer vsp_t_nope_aaaa']) {
      const response = await d.httpFetch('/api/v1/tokens', {
        headers: { ...signed, authorization },
      });
      assert.equal(response.status, 401, JSON.stringify(authorization));
      await response.body?.cancel();
    }
  });

  it('require a same-origin Origin header on mutations from loopback', async () => {
    const own = d.url;
    const missing = await d.httpFetch('/api/v1/board', {
      method: 'PUT',
      headers: { ...signed, 'content-type': 'application/json' },
      body: '{"text":"x"}',
    });
    assert.equal(missing.status, 403);
    await missing.body?.cancel();
    const foreign = await d.httpFetch('/api/v1/board', {
      method: 'PUT',
      headers: {
        ...signed,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: '{"text":"x"}',
    });
    assert.equal(foreign.status, 403);
    await foreign.body?.cancel();
    const same = await d.httpFetch('/api/v1/board', {
      method: 'PUT',
      headers: { ...signed, origin: own, 'content-type': 'application/json' },
      body: '{"text":"from the dashboard"}',
    });
    const sent = await same.json();
    const board = /** @type {{ updatedBy: string }} */ (sent);
    assert.equal(same.status, 200);
    assert.equal(board.updatedBy, 'passkey:laptop');
  });

  it('only accept configured origins once dashboard.origins is set', async () => {
    await d.services.settings.update('dashboard', {
      origins: ['https://hive.example'],
    });
    const local = await d.httpFetch('/api/v1/board', {
      method: 'PUT',
      headers: { ...signed, origin: d.url, 'content-type': 'application/json' },
      body: '{"text":"x"}',
    });
    assert.equal(local.status, 403);
    await local.body?.cancel();
    const configured = await d.httpFetch('/api/v1/board', {
      method: 'PUT',
      headers: {
        ...signed,
        origin: 'https://hive.example',
        'content-type': 'application/json',
      },
      body: '{"text":"y"}',
    });
    assert.equal(configured.status, 200);
    await configured.body?.cancel();
    await d.services.settings.update('dashboard', { origins: [] });
  });

  it('do not count once revoked or for bearer requests', async () => {
    const other = await d.services.webSessions.create({
      credentialId: 'cred',
      ttlMs: 3_600_000,
    });
    await d.services.webSessions.revoke(other.sessionId);
    const revoked = await d.httpFetch('/api/v1/status', {
      headers: webHeaders(d.services, other.sessionId),
    });
    assert.equal(revoked.status, 401);
    await revoked.body?.cancel();
    const { token } = await d.services.tokens.create({
      label: 'api',
      role: 'admin',
    });
    const bearer = await d.httpFetch('/api/v1/board', {
      token,
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{"text":"no origin needed"}',
    });
    assert.equal(bearer.status, 200);
    assert.equal(bearer.headers.get('cache-control'), 'no-store');
    await bearer.body?.cancel();
  });
});
