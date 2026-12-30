import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import consumers from 'node:stream/consumers';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { openStore } from '#store/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { createAuthModule } from '../index.mjs';
import { resetFailedLogins } from '../login-failures.mjs';
import { createAuthenticator } from './fixtures/authenticator.mjs';
import { createBrowser } from './fixtures/browser.mjs';
import { webHeaders } from './session-case.mjs';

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

/**
 * @param {Response} response
 * @returns {Promise<{ status: number, body: any }>}
 * The payload depends on the endpoint and may be empty.
 */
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
 * Completes first-run setup: the owner Claudio's "laptop" passkey, signed in
 * on `ownerBrowser`.
 */
async function registerOwner() {
  const { body } = await newSetupCode();
  const result = await register(ownerBrowser, owner, {
    label: 'laptop',
    setupCode: body.code,
    person: { name: 'Claudio' },
  });
  assert.equal(result.status, 201, JSON.stringify(result.body));
}

/**
 * @param {TestBrowser} browser
 * @param {SoftAuthenticator} authenticator
 * @param {Record<string, unknown>} body
 * @param {{ origin?: string }} [options]
 * @returns {ReturnType<TestBrowser['json']>}
 * The ceremony setup error or the verification response.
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
 * @returns {ReturnType<TestBrowser['json']>}
 * The verification response after ceremony setup succeeds.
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

  it('resumes owner setup, closes it until restart and keeps registration closed', async () => {
    await registerOwner();
    /**
     * @param {Record<string,unknown>} body - Wizard transition
     * @returns {ReturnType<TestBrowser['json']>}
     */
    const change = body => ownerBrowser.json('/api/v1/auth/wizard', { body });
    const progress = {
      action: 'progress',
      step: 'project',
      skipped: ['accounts'],
    };
    const saved = await change(progress);
    assert.equal(saved.status, 200);
    const resumed = await ownerBrowser.json('/api/v1/auth/state');
    assert.equal(resumed.body.wizard.step, 'project');
    assert.deepEqual(resumed.body.wizard.skipped, ['accounts']);
    const finished = await change({ action: 'finish' });
    assert.equal(finished.body.completedBy, resumed.body.user.person.id);
    assert.ok(finished.body.completedAt > 0);
    const blocked = await change(progress);
    assert.equal(blocked.status, 409);
    const closed = await ownerBrowser.json('/api/v1/auth/state');
    assert.deepEqual(closed.body.wizard, finished.body);
    const restarted = await change({ action: 'restart' });
    assert.equal(restarted.body.completedAt, null);
    assert.deepEqual(restarted.body.skipped, []);
    const code = await d.services.webSessions.createSetupCode();
    assert.equal(code, null);
  });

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

  it("takes ceremonies from the dashboard's own port only, until origins are set", async () => {
    const elsewhere = 'http://localhost:1';
    /**
     * A page on another port, whose name `fetch` would not send as the Host.
     * @returns {Promise<{ status: number | undefined, text: string }>}
     * The answer to a sign-in from there.
     */
    const signIn = async () => {
      const sent = httpRequest(`${d.url}/api/v1/auth/login/options`, {
        method: 'POST',
        headers: {
          host: new URL(elsewhere).host,
          origin: elsewhere,
          'content-type': 'application/json',
        },
      });
      sent.end('{}');
      const [response] = await once(sent, 'response');
      const answer = await consumers.text(response);

      return { status: response.statusCode, text: answer };
    };
    const refused = await signIn();
    assert.equal(refused.status, 403);
    assert.match(refused.text, /dashboard\.origins/);

    await d.services.settings.update('dashboard', { origins: [elsewhere] });
    const configured = await signIn();
    assert.equal(configured.status, 200, configured.text);
  });

  it('rejects an attestation signed for another origin, or without user verification', async () => {
    const { body } = await newSetupCode();
    const wrongOrigin = await register(
      ownerBrowser,
      createAuthenticator(),
      { setupCode: body.code, person: { name: 'Claudio' } },
      { origin: 'https://evil.example' }
    );
    assert.equal(wrongOrigin.status, 400);
    assert.match(wrongOrigin.body.error.message, /origin/i);
    const noUv = await register(
      ownerBrowser,
      createAuthenticator({ userVerification: false }),
      {
        setupCode: body.code,
        person: { name: 'Claudio' },
      }
    );
    assert.equal(noUv.status, 400);
    assert.match(noUv.body.error.message, /verif/i);
    const passkeys = await d.services.webSessions.listCredentials();
    assert.equal(passkeys.length, 0);
    const people = await d.services.people.list();
    assert.equal(people.length, 0);
  });

  it('registers the first passkey with the setup code, signs in and closes setup', async () => {
    const { body } = await newSetupCode();
    const options = await ownerBrowser.json('/api/v1/auth/register/options', {
      body: {
        label: 'laptop',
        setupCode: body.code.toLowerCase().replace('-', ''),
        person: { name: 'Claudio', identities: { telegram: ['123456'] } },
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
    assert.equal(verified.body.passkey.person.name, 'Claudio');
    const claudio = await d.services.people.get('Claudio');
    assert.deepEqual(claudio.roles, ['owner']);
    assert.deepEqual(claudio.identities, { telegram: ['123456'] });
    assert.equal(verified.body.passkey.person.id, claudio.id);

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
    assert.deepEqual(state.body.user.person, {
      id: claudio.id,
      name: 'Claudio',
    });

    const replay = await ownerBrowser.json('/api/v1/auth/register/verify', {
      body: { ceremonyId: options.body.ceremonyId, response },
    });
    assert.equal(replay.status, 400);

    const audit = await d.services.audit.list({ action: 'auth.passkey.add' });
    assert.equal(audit.length, 1);
    assert.equal(audit[0]?.data.person, 'Claudio');
    assert.equal(audit[0]?.actorPersonId, claudio.id);
    const created = await d.services.audit.list({ action: 'person.create' });
    assert.equal(created.length, 1);
    assert.equal(created[0]?.target, claudio.id);
  });

  it('tells a right setup code the owners and the platforms with a channel', async () => {
    const ana = await d.services.people.create({
      name: 'Ana',
      roles: ['owner'],
    });
    await d.services.people.create({ name: 'Bob', roles: ['member'] });
    await d.services.settings.update('messaging', {
      channels: [{ id: 'tg', platform: 'telegram' }],
    });
    const { body } = await newSetupCode();
    const check = await ownerBrowser.json('/api/v1/auth/setup/check', {
      body: { code: body.code },
    });
    assert.equal(check.status, 200, JSON.stringify(check.body));
    assert.deepEqual(check.body.owners, [{ id: ana.id, name: 'Ana' }]);
    assert.deepEqual(check.body.platforms, ['telegram']);
  });

  it('gives the first passkey to an owner who exists, adding nobody', async () => {
    const ana = await d.services.people.create({
      name: 'Ana',
      roles: ['owner', 'approver'],
      aliases: ['Anita'],
    });
    const { body } = await newSetupCode();
    const result = await register(ownerBrowser, owner, {
      label: 'phone',
      setupCode: body.code,
      person: 'anita',
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.deepEqual(result.body.passkey.person, { id: ana.id, name: 'Ana' });
    const people = await d.services.people.list();
    assert.equal(people.length, 1);
    const created = await d.services.audit.list({ action: 'person.create' });
    assert.equal(created.length, 0);
    const state = await d.services.webSessions.setupState();
    assert.equal(state.completed, true);
  });

  it("refuses a first passkey that is nobody's, a member's, or a taken name's or chat id's", async () => {
    await d.services.people.create({
      name: 'Bob',
      roles: ['member'],
      aliases: ['Bobby'],
      identities: { telegram: ['42'] },
    });
    const { body } = await newSetupCode();
    /** @type {[unknown, number, RegExp][]} */
    const cases = [
      [undefined, 400, /say who you are/],
      ['Bob', 400, /not an owner/],
      ['Nobody', 404, /not found/],
      [{ name: 'bobby' }, 409, /already names Bob/],
      [{ name: 'Ana', roles: ['member'] }, 400, /roles/],
      [
        { name: 'Ana', identities: { telegram: ['42'] } },
        409,
        /telegram identity 42 already belongs to Bob/,
      ],
    ];
    for (const [person, status, message] of cases) {
      const begun = await ownerBrowser.json('/api/v1/auth/register/options', {
        body: { label: 'laptop', setupCode: body.code, person },
      });
      assert.equal(begun.status, status, JSON.stringify(person));
      assert.match(begun.body.error.message, message);
    }
    const state = await d.services.webSessions.setupState();
    assert.equal(state.completed, false);
    const passkeys = await d.services.webSessions.listCredentials();
    assert.equal(passkeys.length, 0);
  });

  it('adds no owner when the passkey fails to store', async () => {
    const { body } = await newSetupCode();
    const begun = await ownerBrowser.json('/api/v1/auth/register/options', {
      body: {
        label: 'laptop',
        setupCode: body.code,
        person: { name: 'Claudio', identities: { telegram: ['42'] } },
      },
    });
    assert.equal(begun.status, 200, JSON.stringify(begun.body));
    // Someone links the same chat id while the browser makes the passkey.
    await d.services.people.create({
      name: 'Bob',
      roles: ['member'],
      identities: { telegram: ['42'] },
    });
    const result = await ownerBrowser.json('/api/v1/auth/register/verify', {
      body: {
        ceremonyId: begun.body.ceremonyId,
        response: owner.register(begun.body.options, ownerBrowser.origin),
      },
    });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.match(result.body.error.message, /telegram identity 42/);
    const people = await d.services.people.list();
    assert.deepEqual(
      people.map(person => person.name),
      ['Bob']
    );
    const state = await d.services.webSessions.setupState();
    assert.equal(state.completed, false);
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
    const person = await d.services.people.get('Claudio');
    const events = await d.services.audit.list({ action: 'auth.login' });
    assert.equal(events.at(0)?.actorPersonId, person.id);
  });

  it('refuses a cloned authenticator whose counter went backwards', async () => {
    resetFailedLogins();
    await login(createBrowser(d.url), owner);
    await login(createBrowser(d.url), owner);
    owner.rewind();
    owner.rewind();
    const browser = createBrowser(d.url);
    const result = await login(browser, owner);
    assert.equal(result.status, 401);
    assert.equal(browser.jar.size, 0);
    const failed = await d.services.audit.list({ action: 'auth.login.failed' });
    assert.equal(failed.length, 1);
    assert.equal(failed[0]?.target, owner.id);
    assert.equal(failed[0]?.data.reason, 'not verified');
  });

  it('refuses unknown passkeys and reused challenges', async () => {
    resetFailedLogins();
    const browser = createBrowser(d.url);
    const unknown = await login(browser, createAuthenticator());
    assert.equal(unknown.status, 401);
    const again = await login(browser, createAuthenticator());
    assert.equal(again.status, 401);
    const failed = await d.services.audit.list({ action: 'auth.login.failed' });
    assert.deepEqual(
      failed.map(entry => [entry.actor, entry.data.reason]),
      [['anonymous', 'unknown passkey']],
      'once a minute per address'
    );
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
    // As a browser signed in before the page had a key: the cookie alone.
    browser.key = null;
    await login(browser, owner);
    const second = browser.jar.get('vsp_session');
    assert.notEqual(first, second);
    const sessions = await d.services.webSessions.list();
    const hashes = sessions.map(session => session.idHash);
    assert.equal(new Set(hashes).size, hashes.length);
    const stale = await fetch(`${browser.base}/api/v1/status`, {
      headers: webHeaders(d.services, first ?? ''),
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

  it("adds a passkey from a signed-in session, the caller's own unless it names a person", async () => {
    const cookiesBefore = ownerBrowser.setCookies.length;
    const result = await register(ownerBrowser, createAuthenticator(), {
      label: 'phone',
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.signedIn, false);
    assert.equal(result.body.passkey.person.name, 'Claudio');
    assert.equal(ownerBrowser.setCookies.length, cookiesBefore);

    const ana = await d.services.people.create({ name: 'Ana' });
    const forAna = await register(ownerBrowser, createAuthenticator(), {
      label: 'yubikey',
      person: 'Ana',
    });
    assert.equal(forAna.status, 201, JSON.stringify(forAna.body));
    assert.equal(forAna.body.passkey.person.id, ana.id);
    const unknown = await ownerBrowser.json('/api/v1/auth/register/options', {
      body: { label: 'x', person: 'Nobody' },
    });
    assert.equal(unknown.status, 404);
    const fresh = await ownerBrowser.json('/api/v1/auth/register/options', {
      body: { label: 'x', person: { name: 'Eve' } },
    });
    assert.equal(fresh.status, 400);
    assert.match(fresh.body.error.message, /add the person first/);
  });

  it('invites a new person: adds them, and their passkey is theirs', async () => {
    const invited = await d.adminFetch('/api/v1/auth/invites', {
      method: 'POST',
      body: { person: { name: 'Ana', roles: ['approver'] }, ttlHours: 2 },
    });
    const created = await json(invited);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.created, true);
    assert.equal(created.body.person.name, 'Ana');
    assert.match(
      created.body.url,
      /^http:\/\/localhost:\d+\/#\/invite\/[\w-]+$/
    );
    const ana = await d.services.people.get('Ana');
    assert.deepEqual(ana.roles, ['approver']);
    assert.equal(ana.id, created.body.person.id);
    const invites = await d.adminFetch('/api/v1/auth/invites');
    const listed = await json(invites);
    assert.equal(listed.body.invites.length, 1);
    assert.deepEqual(listed.body.invites[0].person, {
      id: ana.id,
      name: 'Ana',
    });

    const guest = createBrowser(d.url);
    const check = await guest.json('/api/v1/auth/invites/check', {
      body: { code: created.body.code },
    });
    assert.equal(check.status, 200);
    assert.deepEqual(check.body.person, { name: 'Ana' });
    assert.equal(check.body.label, '');
    const elsewhere = await guest.json('/api/v1/auth/register/options', {
      body: { invite: created.body.code, person: 'Claudio' },
    });
    assert.equal(elsewhere.status, 400);
    const result = await register(guest, createAuthenticator(), {
      invite: created.body.code,
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.passkey.label, 'passkey');
    assert.deepEqual(result.body.passkey.person, { id: ana.id, name: 'Ana' });
    assert.equal(result.body.signedIn, true);
    const state = await guest.json('/api/v1/auth/state');
    assert.deepEqual(state.body.user.person, { id: ana.id, name: 'Ana' });
    const reuse = await register(createBrowser(d.url), createAuthenticator(), {
      invite: created.body.code,
    });
    assert.equal(reuse.status, 401);
    const audit = await d.services.audit.list({ action: 'person.create' });
    assert.equal(audit[0]?.target, ana.id);
    assert.equal(audit[0]?.actor, 'cli');
  });

  it('invites a person who exists, by name, and refuses one who does not', async () => {
    const ana = await d.services.people.create({ name: 'Ana' });
    const created = await ownerBrowser.json('/api/v1/auth/invites', {
      body: { person: 'ana', label: 'tablet' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.created, false);
    assert.deepEqual(created.body.person, { id: ana.id, name: 'Ana' });
    const guest = createBrowser(d.url);
    const result = await register(guest, createAuthenticator(), {
      invite: created.body.code,
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.passkey.label, 'tablet');
    assert.equal(result.body.passkey.person.id, ana.id);

    const unknown = await ownerBrowser.json('/api/v1/auth/invites', {
      body: { person: 'Nobody' },
    });
    assert.equal(unknown.status, 404);
    const taken = await ownerBrowser.json('/api/v1/auth/invites', {
      body: { person: { name: 'Ana' } },
    });
    assert.equal(taken.status, 409);
    const people = await d.services.people.list();
    assert.equal(people.length, 2);
  });

  it('withdraws open invites with their person', async () => {
    const created = await ownerBrowser.json('/api/v1/auth/invites', {
      body: { person: { name: 'Ana' } },
    });
    assert.equal(created.status, 201);
    const removed = await ownerBrowser.fetch(
      `/api/v1/people/${created.body.person.id}`,
      {
        method: 'DELETE',
      }
    );
    assert.equal(removed.status, 204);
    const invites = await d.services.webSessions.listInvites();
    assert.equal(invites.length, 0);
    const guest = createBrowser(d.url);
    const check = await guest.json('/api/v1/auth/invites/check', {
      body: { code: created.body.code },
    });
    assert.equal(check.status, 404);
  });

  it('audits an invite and its withdrawal under one id, with its person', async () => {
    const created = await ownerBrowser.json('/api/v1/auth/invites', {
      body: { person: { name: 'Ana' } },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.match(created.body.idHash, /^[0-9a-f]{16}$/);
    const revoked = await ownerBrowser.json(
      `/api/v1/auth/invites/${created.body.idHash}`,
      { method: 'DELETE' }
    );
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    const [made] = await d.services.audit.list({
      action: 'auth.invite.create',
    });
    const [withdrawn] = await d.services.audit.list({
      action: 'auth.invite.revoke',
    });
    assert.equal(made?.data.idHash, created.body.idHash);
    assert.equal(withdrawn?.target, created.body.idHash);
    assert.equal(withdrawn?.data.person, 'Ana');
  });

  it('refuses an invite without a person, as an older member stores it', async () => {
    // A cluster member still on the version before passkeys had people.
    const older = openStore({ driver: 'sqlite', path: d.daemon.ctx.paths.db });
    try {
      await older.run(
        'INSERT INTO registration_invites (code_hash, label, expires_at) VALUES (?, ?, ?)',
        [hash('sha256', 'old-code'), 'tablet', Date.now() + 60_000]
      );
    } finally {
      await older.close();
    }
    const guest = createBrowser(d.url);
    const check = await guest.json('/api/v1/auth/invites/check', {
      body: { code: 'old-code' },
    });
    assert.equal(check.status, 404);
    const begun = await guest.json('/api/v1/auth/register/options', {
      body: { invite: 'old-code' },
    });
    assert.equal(begun.status, 401);
  });

  it('renames a passkey and moves it to another person', async () => {
    const ana = await d.services.people.create({ name: 'Ana' });
    const phone = createAuthenticator();
    await register(ownerBrowser, phone, { label: 'phone' });
    const renamed = await ownerBrowser.json(
      `/api/v1/auth/passkeys/${encodeURIComponent(phone.id)}`,
      { method: 'PATCH', body: { label: "Ana's phone" } }
    );
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.label, "Ana's phone");
    assert.equal(renamed.body.person.name, 'Claudio');
    const moved = await ownerBrowser.json(
      `/api/v1/auth/passkeys/${encodeURIComponent(phone.id)}`,
      { method: 'PATCH', body: { person: 'Ana' } }
    );
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(moved.body.person, { id: ana.id, name: 'Ana' });
    assert.equal(moved.body.label, "Ana's phone");
    const empty = await ownerBrowser.json(
      `/api/v1/auth/passkeys/${encodeURIComponent(phone.id)}`,
      { method: 'PATCH', body: {} }
    );
    assert.equal(empty.status, 400);
    const missing = await ownerBrowser.json('/api/v1/auth/passkeys/nope', {
      method: 'PATCH',
      body: { label: 'x' },
    });
    assert.equal(missing.status, 404);
    const audit = await d.services.audit.list({
      action: 'auth.passkey.update',
    });
    assert.equal(audit.length, 2);
    const rename = audit.find(
      entry => /** @type {any} */ (entry.data.from)?.label === 'phone'
    );
    assert.equal(rename?.data.label, "Ana's phone");
    const move = audit.find(entry => entry.data.person === 'Ana');
    assert.deepEqual(move?.data.from, {
      label: "Ana's phone",
      person: 'Claudio',
      personId: renamed.body.person.id,
    });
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
    assert.equal(listed.body.passkeys[0].person.name, 'Claudio');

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
    assert.match(last.body.error.message, /last passkey/);
  });

  it('removes a person with their passkeys and sessions, but never the last passkeys from the web', async () => {
    const invite = await ownerBrowser.json('/api/v1/auth/invites', {
      body: { person: { name: 'Ana', roles: ['owner'] } },
    });
    const anaKey = createAuthenticator();
    const anaBrowser = createBrowser(d.url);
    await register(anaBrowser, anaKey, { invite: invite.body.code });
    const second = await ownerBrowser.json('/api/v1/auth/invites', {
      body: { person: 'Ana' },
    });
    assert.equal(second.status, 201);

    const claudio = await d.services.people.get('Claudio');
    const self = await ownerBrowser.json(`/api/v1/people/${claudio.id}`, {
      method: 'DELETE',
    });
    assert.equal(self.status, 204, JSON.stringify(self.body));
    const passkeys = await d.services.webSessions.listCredentials();
    assert.deepEqual(
      passkeys.map(passkey => passkey.id),
      [anaKey.id]
    );
    const signedOut = await ownerBrowser.fetch('/api/v1/status');
    assert.equal(signedOut.status, 401);
    await signedOut.body?.cancel();
    const audit = await d.services.audit.list({ action: 'person.delete' });
    assert.equal(audit[0]?.data.passkeys, 1);

    const anaPath = `/api/v1/people/${invite.body.person.id}`;
    const lastOwner = await anaBrowser.json(anaPath, {
      method: 'DELETE',
    });
    assert.equal(lastOwner.status, 409);
    assert.match(lastOwner.body.error.message, /Ana is the last owner/);
    await d.services.people.create({ name: 'Bea', roles: ['owner'] });
    const refused = await anaBrowser.json(anaPath, {
      method: 'DELETE',
    });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error.message, /removing Ana .*last passkey/);
    const stillThere = await d.services.people.get('Ana');
    assert.equal(stillThere.name, 'Ana');
    const fromCli = await d.adminFetch(anaPath, {
      method: 'DELETE',
    });
    assert.equal(fromCli.status, 204);
    const none = await d.services.webSessions.listCredentials();
    assert.equal(none.length, 0);
    const invites = await d.services.webSessions.listInvites();
    assert.equal(invites.length, 0);
  });

  it('removes a person with no passkeys from the web', async () => {
    const bob = await d.services.people.create({ name: 'Bob' });
    const removed = await ownerBrowser.fetch(`/api/v1/people/${bob.id}`, {
      method: 'DELETE',
    });
    assert.equal(removed.status, 204);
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

  it('names the person of each session', async () => {
    const listed = await ownerBrowser.json('/api/v1/auth/sessions');
    assert.equal(listed.body.sessions[0].person.name, 'Claudio');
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
    const denied = await d.httpFetch('/api/v1/auth/wizard', {
      token,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'restart' }),
    });
    assert.equal(denied.status, 403);
    await denied.body?.cancel();
  });
});
