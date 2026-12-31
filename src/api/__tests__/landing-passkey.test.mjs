import assert from 'node:assert/strict';
import { it } from 'node:test';

import { landingDecision } from '#git/queue/landing-decision.mjs';
import { readLane, saveLane } from '#git/queue/state.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { ageSessions } from '#test/sessions.mjs';

import { createAuthenticator } from '../auth/__tests__/fixtures/authenticator.mjs';
import { createBrowser } from '../auth/__tests__/fixtures/browser.mjs';

/** @import { Entry } from '#git/queue/merge.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @typedef {ReturnType<typeof createBrowser>} Browser */
/** @typedef {ReturnType<typeof createAuthenticator>} Passkey */

/** Registers a passkey, which signs the browser in.
 * @param {Browser} browser - The browser
 * @param {Passkey} passkey - The passkey
 * @param {Record<string, unknown>} body - What allows it
 * @returns {Promise<void>} */
const register = async (browser, passkey, body) => {
  const begun = await browser.json('/api/v1/auth/register/options', { body });
  const response = passkey.register(begun.body.options, browser.origin);
  const made = await browser.json('/api/v1/auth/register/verify', {
    body: { ceremonyId: begun.body.ceremonyId, response },
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
};

/** Confirms with a passkey in a session, as the dashboard's prompt does.
 * @param {Browser} browser - The browser
 * @param {Passkey} passkey - The passkey
 * @returns {Promise<void>} */
const confirm = async (browser, passkey) => {
  const begun = await browser.json('/api/v1/auth/login/options', {
    body: { confirm: true },
  });
  const response = passkey.assert(begun.body.options, browser.origin);
  const answer = await browser.json('/api/v1/auth/login/verify', {
    body: { ceremonyId: begun.body.ceremonyId, response, confirm: true },
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
};

/** Checked work that waits for its landing decision.
 * @param {TestDaemon} d - The daemon
 * @returns {Promise<{ project: string, decision: string }>} Its ids */
const waiting = async d => {
  const { ctx } = d.daemon;
  const { projects, queue } = d.services;
  const project = await projects.create({
    name: 'app',
    sourceKind: 'git',
    source: 'https://example.test/owner/app.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      mergeQueue: { enabled: true, approvalMode: 'standing' },
    },
  });
  const job = await queue.enqueue(
    { project: project.id, title: 'Reviewed work', prompt: 'Do it.' },
    { by: 'token:script' }
  );
  const stored = await readLane(ctx, project);
  /** @type {Entry} */
  const entry = {
    id: job.id,
    head: 'a'.repeat(40),
    candidate: 'b'.repeat(40),
    checkedHead: 'b'.repeat(40),
    checkedBase: 'c'.repeat(40),
    base: 'c'.repeat(40),
    reviewedAt: Date.now(),
    review: 'review',
    priority: 0,
    depends: [],
    state: 'needs decision',
    requester: 'token:script',
    author: 'token:script',
  };
  const lane = { ...stored, entries: [entry] };
  await landingDecision(ctx, lane, entry);
  await saveLane(ctx, stored, lane);
  return { project: project.id, decision: entry.decisionRef ?? '' };
};

it('keeps the passkey that confirmed on a grant and an answer, not the one signed in with', async t => {
  const d = await startTestDaemon({ modules: routeModules() });
  t.after(() => d.stop());
  const { approvals, kv, people, webSessions } = d.services;
  const signedIn = createAuthenticator();
  const confirming = createAuthenticator();
  const browser = createBrowser(d.url);
  const code = await webSessions.createSetupCode();
  await register(browser, signedIn, {
    label: 'laptop',
    setupCode: code?.code,
    person: { name: 'Dina' },
  });
  const invite = await webSessions.inviteFor({ person: 'Dina' });
  await register(createBrowser(d.url), confirming, {
    label: 'phone',
    invite: invite.code,
  });
  await ageSessions(d, 11 * 60_000);
  await confirm(browser, confirming);
  const { project, decision } = await waiting(d);
  /** @param {string} path - Below /api/v1
   * @param {Record<string, unknown>} body - What */
  const post = async (path, body) => {
    const response = await browser.fetch(`/api/v1${path}`, {
      method: 'POST',
      body,
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
  };

  await post('/merge-queue', { action: 'grant', id: project });
  const found = await d.services.projects.get(project);
  const { grant } = await readLane(d.daemon.ctx, found);
  assert.equal(
    /** @type {{ passkey?: string }} */ (grant).passkey,
    confirming.id
  );

  await post(`/approvals/${decision}/choose`, { option: 'Land tested commit' });
  const { id } = await approvals.get(decision);
  const dina = await people.get('Dina');
  const noted = await kv.get('landing.passkey', `${id}:person:${dina.id}`);
  assert.deepEqual(noted, { passkey: confirming.id });
});
