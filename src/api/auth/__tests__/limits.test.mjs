import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createManualClock } from '#test/clock.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { createAuthModule } from '../index.mjs';
import { createFailureThrottle } from '../throttle.mjs';
import { createAuthenticator } from './fixtures/authenticator.mjs';
import { createBrowser } from './fixtures/browser.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

describe('failure throttle', () => {
  it('locks a client after the limit and reopens when the window passes', () => {
    const clock = createManualClock(1_000_000);
    const throttle = createFailureThrottle({
      clock,
      limit: 3,
      windowMs: 60_000,
      what: 'setup code attempts',
    });
    for (let i = 0; i < 3; i++) {
      throttle.check('10.0.0.1');
      throttle.fail('10.0.0.1');
    }
    assert.throws(() => throttle.check('10.0.0.1'), {
      code: 'E_RATE_LIMITED',
      message: /setup code attempts.*1 min/,
    });
    throttle.check('10.0.0.2');
    clock.advance(60_001);
    throttle.check('10.0.0.1');
    throttle.fail('10.0.0.1');
    throttle.reset();
    throttle.check('10.0.0.1');
  });

  it('caps guesses spread over many addresses and remembers a bounded number of them', () => {
    const clock = createManualClock(1_000_000);
    const throttle = createFailureThrottle({
      clock,
      limit: 3,
      totalLimit: 10,
      maxClients: 4,
      windowMs: 60_000,
    });
    for (let i = 0; i < 10; i++) {
      throttle.check(`2001:db8::${i}`);
      throttle.fail(`2001:db8::${i}`);
    }
    assert.throws(() => throttle.check('2001:db8::ff'), {
      code: 'E_RATE_LIMITED',
    });
    clock.advance(60_001);
    throttle.check('2001:db8::ff');
    for (let i = 0; i < 3; i++) {
      throttle.fail('10.0.0.1');
    }
    for (let i = 0; i < 4; i++) {
      throttle.fail(`10.0.1.${i}`);
    }
    throttle.check('10.0.0.1');
  });
});

describe('auth endpoints behind configured origins', () => {
  /** @type {TestDaemon} */
  let d;
  before(async () => {
    d = await startTestDaemon({ modules: [createAuthModule()] });
  });
  after(() => d.stop());

  it('uses dashboard.rpId and dashboard.origins for the ceremony', async () => {
    await d.services.settings.update('dashboard', {
      rpId: 'example.com',
      origins: ['https://hive.example.com'],
    });
    const created = await d.adminFetch('/api/v1/auth/setup-code', {
      method: 'POST',
      body: {},
    });
    const setup = await created.json();
    const { code } = /** @type {{ code: string }} */ (setup);
    const browser = createBrowser(d.url, {
      origin: 'https://hive.example.com',
    });
    const begun = await browser.json('/api/v1/auth/register/options', {
      body: { setupCode: code, label: 'key', person: { name: 'Owner' } },
    });
    assert.equal(begun.status, 200, JSON.stringify(begun.body));
    assert.equal(begun.body.options.rp.id, 'example.com');
    const authenticator = createAuthenticator();
    const response = authenticator.register(
      begun.body.options,
      'https://hive.example.com'
    );
    const verified = await browser.json('/api/v1/auth/register/verify', {
      body: { ceremonyId: begun.body.ceremonyId, response },
    });
    assert.equal(verified.status, 201, JSON.stringify(verified.body));

    const local = createBrowser(d.url);
    const refused = await local.json('/api/v1/auth/login/options', {
      body: {},
    });
    assert.equal(refused.status, 403);

    const invite = await d.adminFetch('/api/v1/auth/invites', {
      method: 'POST',
      body: { person: 'Owner', label: 'spare' },
    });
    const issued = await invite.json();
    const { url } = /** @type {{ url: string }} */ (issued);
    assert.match(url, /^https:\/\/hive\.example\.com\/#\/invite\//);
  });

  it('explains an rpId that does not cover the origin', async () => {
    await d.services.settings.update('dashboard', { rpId: 'other.org' });
    const browser = createBrowser(d.url, {
      origin: 'https://hive.example.com',
    });
    const begun = await browser.json('/api/v1/auth/login/options', {
      body: {},
    });
    assert.equal(begun.status, 400);
    assert.match(begun.body.error.message, /rpId other\.org/);
    await d.services.settings.update('dashboard', { rpId: null, origins: [] });
  });

  it('rate-limits guesses at the setup code per client', async () => {
    const browser = createBrowser(d.url);
    const statuses = [];
    for (let i = 0; i < 12; i++) {
      const result = await browser.json('/api/v1/auth/setup/check', {
        body: { code: `WRONG-${i}` },
      });
      statuses.push(result.status);
    }
    assert.ok(statuses.includes(429), statuses.join(','));
    const last = await browser.json('/api/v1/auth/setup/check', {
      body: { code: 'WRONG' },
    });
    assert.equal(last.body.error.code, 'E_RATE_LIMITED');
  });
});

describe('setup code guesses from strangers', () => {
  /** @type {TestDaemon} */
  let d;
  before(async () => {
    d = await startTestDaemon({
      modules: [createAuthModule()],
      env: { VESPIARY_TRUST_PROXY: '127.0.0.1' },
    });
  });
  after(() => d.stop());

  it('do not lock the owner out of first-run setup', async () => {
    const created = await d.adminFetch('/api/v1/auth/setup-code', {
      method: 'POST',
      body: {},
    });
    const setup = await created.json();
    const { code } = /** @type {{ code: string }} */ (setup);
    const browser = createBrowser(d.url);
    for (const attacker of ['203.0.113.1', '203.0.113.2', '203.0.113.3']) {
      for (let i = 0; i < 10; i++) {
        const guess = await browser.json('/api/v1/auth/setup/check', {
          body: { code: `WRONG-${i}` },
          headers: { 'x-forwarded-for': attacker },
        });
        assert.equal(guess.status, 401);
      }
    }
    const owner = await browser.json('/api/v1/auth/setup/check', {
      body: { code },
      headers: { 'x-forwarded-for': '198.51.100.7' },
    });
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
  });
});
