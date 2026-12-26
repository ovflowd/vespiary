import assert from 'node:assert/strict';
/** @import { Services } from '../../services/types.d.ts' */
/** @import { TestDaemon } from '../../__tests__/fixtures/types.d.ts' */
import { it } from 'node:test';

import { laneFor } from '#git/queue/policy.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { call, connect } from '#test/mcp-client.mjs';
import { routeModules } from '#test/route-modules.mjs';

const head = 'a'.repeat(40);
const managed = /** @type {const} */ ([
  'pause',
  'resume',
  'retry',
  'retry-failed',
  'remove-failed',
  'revoke',
  'reconcile',
]);
const accept = () => ({
  action: /** @type {const} */ ('accept'),
  content: { confirm: true },
});

/**
 * A daemon with a paused queue that holds failed work and a grant.
 * @returns
 * {Promise<{ d: TestDaemon;
 *   services: Services;
 *   token: string;
 *   job: string;
 *   project: string;
 *   lane: () => Promise<any>;
 *   args: (action: string) => { id: string;
 *   candidate?: string | undefined;
 *   outcome?: string | undefined;
 *   action: string;
 *   };
 *   [Symbol.asyncDispose]: () => Promise<void>;
 *   }>}
 */
async function setup() {
  const d = await startTestDaemon({
    modules: routeModules(),
  });
  const { services } = d;
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.test/o/demo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });
  const job = await services.queue.enqueue(
    { project: project.id, title: 'Work', prompt: 'Do it' },
    { by: 'person:someone' }
  );
  const { key, terms } = await laneFor({ services }, project);
  const failed = {
    id: job.id,
    author: 'person:someone',
    requester: 'merge-queue',
    people: ['person:someone'],
    head,
    reviewedAt: Date.now(),
    review: 'j_review',
    priority: 0,
    depends: [],
    state: 'failed',
    reason: 'Checks failed',
  };
  await services.kv.set('merge.queue', key, {
    project: project.id,
    name: project.name,
    base: 'main',
    key,
    terms,
    paused: true,
    entries: [failed],
    grant: { actor: 'person:x', since: 1, until: Date.now() + 3600000 },
  });
  const token = await services.tokens.create({ label: 'ci', role: 'admin' });
  return {
    d,
    services,
    token: token.token,
    job: job.id,
    project: project.id,
    lane: () => services.kv.get('merge.queue', key),
    /**
     * @param {string} action - Queue command
     * @returns {{ id: string; candidate?: string | undefined; outcome?: string | undefined; action: string; }}
     */
    args: action => ({
      action,
      id: action === 'retry' ? job.id : project.id,
      ...(action === 'reconcile' && {
        id: job.id,
        candidate: head,
        outcome: 'not-landed',
      }),
    }),
    [Symbol.asyncDispose]: () => d.stop(),
  };
}

it('refuses a token every owner action of the queue, as HTTP does', async () => {
  await using h = await setup();
  const before = await h.lane();
  let asked = 0;
  const elicit = () => {
    asked++;
    return accept();
  };
  for (const options of [{ elicit }, {}]) {
    const client = await connect(h.d.url, h.token, options);
    for (const action of managed) {
      const done = await call(client, 'merge_queue_manage', h.args(action));
      assert.equal(done.isError, true, `${action}: ${done.text}`);
      assert.match(done.text, /Owner approval required/, action);
      const http = await h.d.httpFetch('/api/v1/merge-queue', {
        method: 'POST',
        token: h.token,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(h.args(action)),
      });
      assert.equal(http.status, 403, action);
    }
    await client.close();
  }
  assert.equal(asked, 0, 'nobody is asked to confirm what is refused');
  const pending = await h.services.approvals.list({ state: 'pending' });
  assert.deepEqual(pending, [], 'and no approval is filed for it');
  const after = await h.lane();
  assert.deepEqual(after, before);
});

it('lets a client on the server itself manage the queue, once confirmed', async () => {
  await using h = await setup();
  const client = await connect('http://localhost', undefined, {
    socket: h.d.socket,
    elicit: accept,
  });
  /**
   * @param {string} action - Queue command
   * @returns {Promise<any>}
   */
  const manage = async action => {
    const done = await call(client, 'merge_queue_manage', h.args(action));
    assert.equal(done.isError, false, `${action}: ${done.text}`);
    return h.lane();
  };
  const resumed = await manage('resume');
  assert.equal(resumed.paused, false);
  const paused = await manage('pause');
  assert.equal(paused.paused, true);
  const revoked = await manage('revoke');
  assert.equal(revoked.grant, undefined);
  const removed = await manage('remove-failed');
  assert.equal(removed.entries[0].state, 'removed');
  // Only a fresh passkey sign-in settles an unknown landing, here as there.
  const outcome = await call(client, 'merge_queue_manage', h.args('reconcile'));
  assert.match(outcome.text, /passkey/);
  const http = await h.d.adminFetch('/api/v1/merge-queue', {
    method: 'POST',
    body: h.args('reconcile'),
  });
  assert.equal(http.status, 403);
  await client.close();
});
