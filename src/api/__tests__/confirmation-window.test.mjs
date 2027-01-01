import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { MINUTE_MS } from '#core/constants.mjs';
import { openStore } from '#store/index.mjs';
import { signIn, startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';

import { createAuthenticator } from '../auth/__tests__/fixtures/authenticator.mjs';
import { createBrowser } from '../auth/__tests__/fixtures/browser.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { TestBrowser } from '../auth/__tests__/fixtures/browser.mjs' */

/** @typedef {{ d: TestDaemon, browser: TestBrowser, passkey: ReturnType<typeof createAuthenticator>, olive: string, store?: ReturnType<typeof openStore> }} Lab */

const WINDOW = '/settings/dashboard';
/** Something on the list that changes nothing: the token is refused later. */
const PROBE = { label: 'probe', permissions: ['ask'] };

/**
 * @param {Lab} lab - The daemon and its owner's browser
 * @param {string} method - HTTP method
 * @param {string} path - Below /api/v1
 * @param {unknown} [body] - JSON body
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const send = (lab, method, path, body) =>
  lab.browser.json(`/api/v1${path}`, { method, body });

/**
 * @param {Lab} lab - The daemon and its owner's browser
 * @returns {Promise<void>}
 */
const confirm = async lab => {
  const begun = await send(lab, 'POST', '/auth/login/options', {
    confirm: true,
  });
  const response = lab.passkey.assert(begun.body.options, lab.browser.origin);
  const done = await send(lab, 'POST', '/auth/login/verify', {
    ceremonyId: begun.body.ceremonyId,
    response,
    confirm: true,
  });
  assert.equal(done.status, 200, JSON.stringify(done.body));
};

/**
 * Lets time pass for every confirmation given so far.
 *
 * @param {Lab} lab - The daemon
 * @param {number} minutes - How long
 * @returns {Promise<void>}
 */
const pass = async ({ store }, minutes) => {
  const ms = minutes * MINUTE_MS;
  await store?.run(
    `UPDATE web_sessions SET created_at = created_at - ?, confirmed_until = confirmed_until - ?,
       last_seen_at = last_seen_at - ?`,
    [ms, ms, ms]
  );
};

/**
 * Sets the window as the CLI on the server does.
 *
 * @param {Lab} lab - The daemon
 * @param {number} confirmationMinutes - The window
 * @returns {Promise<void>}
 */
const setWindow = async ({ d }, confirmationMinutes) => {
  const done = await d.adminFetch(`/api/v1${WINDOW}`, {
    method: 'PATCH',
    body: { confirmationMinutes },
  });
  const text = await done.text();
  assert.equal(done.status, 200, text);
};

/**
 * @param {Lab} lab - The daemon and its owner's browser
 * @returns {ReturnType<typeof send>} A token made, or why not
 */
const probe = lab => send(lab, 'POST', '/tokens', PROBE);

/** @param {{ status: number, body: any }} answer - A refused request */
const assertAsks = answer => {
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.error.code, 'E_CONFIRM', answer.body.error.message);
};

/**
 * @param {Lab} lab - The daemon
 * @param {Record<string, unknown>} data - The request
 * @returns {Promise<{ ref: string, id: string }>} A request filed after every
 * confirmation so far
 */
const laterRequest = async ({ d }, data) => {
  await sleep(5);
  return d.services.approvals.create(/** @type {any} */ (data), {
    system: true,
  });
};

/**
 * @param {Lab} lab - The daemon
 * @returns {ReturnType<typeof laterRequest>} An upgrade of the owner's own
 */
const upgrade = lab =>
  laterRequest(lab, {
    kind: 'updates.system',
    summary: 'Upgrade 1 package',
    requestedBy: 'passkey:laptop',
    requesterId: lab.olive,
  });

/**
 * @param {Lab} lab - The daemon
 * @returns {ReturnType<typeof laterRequest>} A review to accept
 */
const stuckReview = lab =>
  laterRequest(lab, {
    kind: 'approval',
    summary: 'Stuck',
    requestedBy: 'review-autopilot',
  });

/**
 * @param {Lab} lab - A confirmed browser
 * @param {TestContext} t - The test
 * @returns {Promise<void>}
 */
const coversLaterRequests = async (lab, t) => {
  await confirm(lab);
  await pass(lab, 9);
  const own = await upgrade(lab);
  const approved = await send(lab, 'POST', `/approvals/${own.ref}/approve`, {
    confirm: own.ref,
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));

  const review = await stuckReview(lab);
  // What accepting does needs a real review: only the passkey is at stake.
  const decide = t.mock.method(
    lab.d.services.approvals,
    'decide',
    async () => ({
      ...review,
      selfDecision: false,
    })
  );
  const one = await send(lab, 'POST', `/approvals/${review.ref}/approve`, {
    confirm: review.ref,
    reviewChoice: 'land',
  });
  assert.equal(one.status, 200, JSON.stringify(one.body));
  const many = await send(lab, 'POST', '/approvals/bulk-decide', {
    action: 'review',
    ids: [review.ref],
    reviewChoice: 'land',
  });
  assert.equal(many.body.decided?.length, 1, JSON.stringify(many.body));
  assert.deepEqual(
    decide.mock.calls.map(
      ({ arguments: args }) => /** @type {any} */ (args[1]).passkeyConfirmed
    ),
    [true, true]
  );

  await pass(lab, 2);
  const late = await send(lab, 'POST', `/approvals/${review.ref}/approve`, {
    confirm: review.ref,
    reviewChoice: 'land',
  });
  assertAsks(late);
};

/**
 * @param {Lab} lab - The daemon and its owner's browser
 * @returns {Promise<void>}
 */
const ownerSetsIt = async lab => {
  await setWindow(lab, 10);
  await confirm(lab);
  await pass(lab, 11);
  const unconfirmed = await send(lab, 'PATCH', WINDOW, {
    confirmationMinutes: 30,
  });
  assertAsks(unconfirmed);
  assert.equal(
    unconfirmed.body.error.message,
    'Let a passkey confirmation count for 30 minutes instead of 10'
  );
  assert.equal(unconfirmed.body.error.details.minutes, 10);

  await confirm(lab);
  const set = await send(lab, 'PATCH', WINDOW, { confirmationMinutes: 30 });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  const state = await send(lab, 'GET', '/auth/state');
  assert.equal(state.body.session.confirmationMinutes, 30);

  await confirm(lab);
  await pass(lab, 29);
  const within = await probe(lab);
  assert.equal(within.status, 201, JSON.stringify(within.body));
  await pass(lab, 2);
  const over = await probe(lab);
  assertAsks(over);
  assert.equal(over.body.error.details.minutes, 30);
};

/**
 * @param {Lab} lab - The daemon and its owner's browser
 * @returns {Promise<void>}
 */
const shorterAtOnce = async lab => {
  await setWindow(lab, 30);
  await confirm(lab);
  await pass(lab, 5);
  await setWindow(lab, 4);
  const shortened = await probe(lab);
  assertAsks(shortened);
  const raise = await send(lab, 'PATCH', WINDOW, { confirmationMinutes: 30 });
  assertAsks(raise);
};

/**
 * @param {Lab} lab - The daemon and its owner's browser
 * @returns {Promise<void>}
 */
const longerFromNext = async lab => {
  await setWindow(lab, 10);
  await confirm(lab);
  await pass(lab, 11);
  await setWindow(lab, 60);
  const ended = await probe(lab);
  assertAsks(ended);
  await confirm(lab);
  await pass(lab, 59);
  const next = await probe(lab);
  assert.equal(next.status, 201, JSON.stringify(next.body));
};

/**
 * @param {Lab} lab - The daemon and its owner's browser
 * @returns {Promise<void>}
 */
const shortenedStaysEnded = async lab => {
  await setWindow(lab, 30);
  await confirm(lab);
  await pass(lab, 5);
  await setWindow(lab, 4);
  await setWindow(lab, 30);
  const revived = await probe(lab);
  assertAsks(revived);

  // A session from before the end was kept had the default of its time.
  await confirm(lab);
  await lab.store?.run('UPDATE web_sessions SET confirmed_until = NULL');
  await pass(lab, 5);
  await setWindow(lab, 4);
  await setWindow(lab, 30);
  const older = await probe(lab);
  assertAsks(older);

  // One still within the shorter window keeps that much of it.
  await confirm(lab);
  await setWindow(lab, 4);
  await setWindow(lab, 30);
  await pass(lab, 3);
  const still = await probe(lab);
  assert.equal(still.status, 201, JSON.stringify(still.body));
  await pass(lab, 2);
  const cut = await probe(lab);
  assertAsks(cut);
};

/**
 * @param {Lab} lab - The daemon
 * @returns {Promise<void>}
 */
const noTokenSetsIt = async lab => {
  const { tokens } = lab.d.services;
  await setWindow(lab, 30);
  const made = [];
  for (const role of /** @type {const} */ ([
    'admin',
    'orchestrator',
    'agent',
    'observer',
  ])) {
    const token = await tokens.create({ label: `window-${role}`, role });
    made.push(token.token);
  }
  const own = await tokens.createFor({
    personId: lab.olive,
    label: 'window-own',
    permissions: ['owner'],
  });
  made.push(own.token);
  for (const token of made) {
    for (const [method, body] of /** @type {const} */ ([
      ['PATCH', { confirmationMinutes: 60 }],
      ['PATCH', { confirmationMinutes: 1 }],
      // Replacing the section without it would set the default.
      ['PUT', {}],
    ])) {
      const answer = await lab.d.httpFetch(`/api/v1${WINDOW}`, {
        method,
        token,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await answer.text();
      assert.equal(answer.status, 403, text);
    }
  }
  const { confirmationMinutes } =
    await lab.d.services.settings.get('dashboard');
  assert.equal(confirmationMinutes, 30);
};

/**
 * @param {Lab} lab - The daemon
 * @returns {Promise<void>}
 */
const boundsHold = async lab => {
  for (const confirmationMinutes of [0, 61, 480, 1.5]) {
    const refused = await lab.d.adminFetch(`/api/v1${WINDOW}`, {
      method: 'PATCH',
      body: { confirmationMinutes },
    });
    assert.equal(refused.status, 400, `${confirmationMinutes}`);
  }
  await setWindow(lab, 1);
  await setWindow(lab, 60);
};

/**
 * @param {Lab} lab - The daemon and its owner's browser
 * @returns {Promise<void>}
 */
const useProlongsNothing = async lab => {
  await setWindow(lab, 10);
  await confirm(lab);
  await pass(lab, 6);
  // What a request of the session moves: how long it may go unused.
  const seen = () =>
    lab.store?.get('SELECT MAX(last_seen_at) AS at FROM web_sessions');
  const earlier = await seen();
  const read = await send(lab, 'GET', '/auth/state');
  assert.equal(read.status, 200);
  const used = await probe(lab);
  assert.equal(used.status, 201, JSON.stringify(used.body));
  const later = await seen();
  assert.ok(Number(later?.at) > Number(earlier?.at), 'the session was used');
  await pass(lab, 5);
  const late = await probe(lab);
  assertAsks(late);
};

/**
 * @param {Lab} lab - The daemon and its owner's browser
 * @returns {Promise<void>}
 */
const changeTakesANewOne = async lab => {
  await setWindow(lab, 60);
  await confirm(lab);
  await pass(lab, 11);
  const other = await probe(lab);
  assert.equal(other.status, 201, JSON.stringify(other.body));
  for (const [method, path, body] of /** @type {const} */ ([
    ['PATCH', WINDOW, { confirmationMinutes: 30 }],
    ['PUT', WINDOW, {}],
    ['PATCH', '/settings', { dashboard: { confirmationMinutes: 30 } }],
  ])) {
    const refused = await send(lab, method, path, body);
    assertAsks(refused);
    assert.equal(refused.body.error.details.line, 'confirmation');
  }
  const kept = await lab.d.services.settings.get('dashboard');
  assert.equal(kept.confirmationMinutes, 60);

  await confirm(lab);
  await pass(lab, 9);
  const set = await send(lab, 'PATCH', WINDOW, { confirmationMinutes: 30 });
  assert.equal(set.status, 200, JSON.stringify(set.body));
};

/**
 * @param {Lab} lab - The daemon and its owner's browser
 * @returns {Promise<void>}
 */
const onlyAnOwnerSetsIt = async lab => {
  await setWindow(lab, 30);
  const manager = await lab.d.services.people.create({
    name: 'Mona',
    groups: [{ group: 'admin', projects: null }],
  });
  // Signed in just now, so only who they are is at stake.
  const { headers } = await signIn(lab.d, manager.id);
  for (const [method, body] of /** @type {const} */ ([
    ['PATCH', { confirmationMinutes: 60 }],
    ['PATCH', { confirmationMinutes: 1 }],
    ['PUT', {}],
  ])) {
    const answer = await lab.d.httpFetch(`/api/v1${WINDOW}`, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const refused = /** @type {any} */ (await answer.json());
    assert.equal(answer.status, 403, JSON.stringify(refused));
    assert.equal(refused.error.code, 'E_FORBIDDEN');
    assert.match(refused.error.message, /dashboard\.confirmationMinutes/);
  }
  const kept = await lab.d.services.settings.get('dashboard');
  assert.equal(kept.confirmationMinutes, 30);
};

/**
 * @param {Lab} lab - The daemon and its owner's browser
 * @returns {Promise<void>}
 */
const changesAreAudited = async lab => {
  await setWindow(lab, 10);
  await confirm(lab);
  const set = await send(lab, 'PATCH', WINDOW, { confirmationMinutes: 20 });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  await confirm(lab);
  const reset = await send(lab, 'PUT', WINDOW, {});
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  await confirm(lab);
  const many = await send(lab, 'PATCH', '/settings', {
    dashboard: { confirmationMinutes: 40 },
  });
  assert.equal(many.status, 200, JSON.stringify(many.body));
  await setWindow(lab, 25);

  const answer = await lab.d.adminFetch('/api/v1/audit?limit=100');
  const { entries } = /** @type {any} */ (await answer.json());
  const written = entries.filter((/** @type {any} */ { action }) =>
    action.startsWith('settings.')
  );
  assert.deepEqual(
    written
      .slice(0, 4)
      .map((/** @type {any} */ entry) => [
        entry.action,
        entry.via,
        entry.actorPersonId === lab.olive,
        entry.data.confirmationWindow,
      ]),
    [
      ['settings.update', 'socket', false, { before: 40, after: 25 }],
      ['settings.update', 'web', true, { before: 10, after: 40 }],
      ['settings.replace', 'web', true, { before: 20, after: 10 }],
      ['settings.update', 'web', true, { before: 10, after: 20 }],
    ]
  );
};

/**
 * @param {string} driver - Which database
 * @param {AsyncDisposableStack} resources - What to clean up
 * @returns {Promise<Lab>} A daemon and the signed-in browser of its owner
 */
const start = async (driver, resources) => {
  let env;
  if (driver === 'postgres') {
    const schema = await createTestSchema(String(PG_URL));
    resources.use(schema);
    env = { VESPIARY_STORE_URL: schema.url };
  }
  const d = await startTestDaemon({ modules: routeModules(), env });
  resources.defer(() => d.stop());
  const store = openStore(
    env
      ? { driver: 'postgres', url: env.VESPIARY_STORE_URL }
      : { driver: 'sqlite', path: d.daemon.ctx.paths.db }
  );
  resources.defer(() => store.close());
  const browser = createBrowser(d.url);
  const passkey = createAuthenticator();
  const lab = { d, browser, passkey, olive: '', store };
  const code = await d.services.webSessions.createSetupCode();
  const begun = await send(lab, 'POST', '/auth/register/options', {
    label: 'laptop',
    setupCode: code?.code,
    person: { name: 'Olive' },
  });
  const response = passkey.register(begun.body.options, browser.origin);
  const done = await send(lab, 'POST', '/auth/register/verify', {
    ceremonyId: begun.body.ceremonyId,
    response,
  });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  ({ id: lab.olive } = await d.services.people.get('Olive'));
  return lab;
};

for (const driver of DRIVERS) {
  describe(`the passkey confirmation window on ${driver}`, () => {
    const resources = new AsyncDisposableStack();
    /** @type {Lab} */
    let lab;
    before(async () => {
      lab = await start(driver, resources);
    });
    after(() => resources.disposeAsync());

    it('covers, for ten minutes unless set, what was asked for after it', t =>
      coversLaterRequests(lab, t));
    it('is set by an owner who confirmed, and holds as long as it says', () =>
      ownerSetsIt(lab));
    it('ends older confirmations at once when shortened', () =>
      shorterAtOnce(lab));
    it('brings no ended confirmation back when lengthened', () =>
      longerFromNext(lab));
    it('keeps what shortening ended ended, when lengthened again', () =>
      shortenedStaysEnded(lab));
    it('is not prolonged by using the session', () => useProlongsNothing(lab));
    it('is changed only with a confirmation of the last ten minutes', () =>
      changeTakesANewOne(lab));
    it('is set by no API token', () => noTokenSetsIt(lab));
    it('is set by no manager who is no owner', () => onlyAnOwnerSetsIt(lab));
    it('is audited, as it was and as it is', () => changesAreAudited(lab));
    it('takes 1 to 60 whole minutes', () => boundsHold(lab));
  });
}
