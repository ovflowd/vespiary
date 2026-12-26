import assert from 'node:assert/strict';
import { it } from 'node:test';

import { expectJson, startTestDaemon } from '#test/daemon.mjs';

for (const role of /** @type {const} */ (['orchestrator', 'socket', 'admin'])) {
  for (const action of ['approve', 'deny']) {
    it(`notification CTA ${action} rejects the ${role} requester`, async () => {
      const d = await startTestDaemon();
      try {
        /** @type {{token:string}|undefined} */
        let credentials;
        if (role !== 'socket') {
          credentials = await d.services.tokens.create({
            label: 'requester',
            role,
          });
        }
        /**
         * Use the same caller for the request, inbox and approval page decision.
         * @param {string} path - API route
         * @param {object} [body] - POST body
         * @returns {Promise<Response>}
         */
        const send = (path, body) => {
          const method = body ? 'POST' : 'GET';
          if (!credentials) {
            return d.adminFetch(path, { method, body });
          }

          return d.httpFetch(path, {
            token: credentials.token,
            method,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
        };
        const created = await send('/api/v1/approvals', {
          kind: 'shell',
          summary: 'confirm',
          timeoutSec: 60,
        });
        const approval = await expectJson(created, 201);
        const inbox = await send('/api/v1/notifications');
        const page = await expectJson(inbox, 200);
        const row = page.items.find(
          (/** @type {{ref?:string}} */ item) => item.ref === approval.ref
        );
        assert.ok(row);
        assert.equal(row.path, `/approvals?ref=${approval.ref}`);
        const decision = await send(
          `/api/v1/approvals/${row.ref}/${action}`,
          {}
        );
        await expectJson(decision, 403);
        const pending = await d.services.approvals.get(row.ref);
        assert.equal(pending.state, 'pending');
      } finally {
        await d.stop();
      }
    });
  }
}

it('counts only human requests in the sidebar and bell and protects standing answers', async () => {
  await using d = await startTestDaemon();
  const { requests, tokens } = d.services;
  const owner = await requests.post({
    text: 'May I have the access token?',
    fromLabel: 'Reviewer',
    source: 'mcp',
  });
  const agent = await requests.post({
    text: 'What should I review?',
    fromLabel: 'Reviewer',
    source: 'mcp',
  });
  const statusResponse = await d.adminFetch('/api/v1/status');
  const status = await expectJson(statusResponse, 200);
  assert.equal(status.requests.open, 2);
  assert.equal(status.requests.waiting, 2);
  assert.equal(status.requests.waitingForHuman, 1);

  const inboxResponse = await d.adminFetch('/api/v1/notifications');
  const inbox = await expectJson(inboxResponse, 200);
  assert.equal(inbox.count, 1);
  assert.deepEqual(
    inbox.items
      .filter((/** @type {{kind:string}} */ item) => item.kind === 'request')
      .map((/** @type {{path:string}} */ item) => item.path),
    [`/requests/${owner.id}`]
  );

  const result = await d.adminFetch('/api/v1/requests?group=agent&limit=1');
  const list = await expectJson(result, 200);
  assert.equal(list.requests[0].id, agent.id);
  assert.equal(list.groups.waiting, status.requests.waiting);
  assert.deepEqual(list.groups, {
    waiting: 2,
    human: 1,
    agent: 1,
    answered: 0,
    closed: 0,
  });

  const { token } = await tokens.create({
    label: 'observer',
    role: 'observer',
  });
  const update = {
    standingAnswers: [{ question: 'Which branch?', answer: 'main' }],
  };
  const denied = await d.httpFetch('/api/v1/settings/requests', {
    token,
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(update),
  });
  await expectJson(denied, 403);
  const saved = await d.adminFetch('/api/v1/settings/requests', {
    method: 'PATCH',
    body: update,
  });
  const entry = await expectJson(saved, 200);
  assert.deepEqual(entry.value, update);
});

it('audits the selected notification keys and undoes only their read state', async () => {
  await using d = await startTestDaemon();
  await d.services.requests.post({
    text: 'May I have the access token?',
    fromLabel: 'Reviewer',
    source: 'mcp',
  });
  const response = await d.adminFetch('/api/v1/notifications');
  const inbox = await expectJson(response, 200);
  const key = inbox.items[0].key;
  for (const read of [true, false]) {
    const result = await d.adminFetch('/api/v1/notifications', {
      method: 'POST',
      body: { action: 'readSelected', keys: [key], read },
    });
    const changed = await expectJson(result, 200);
    assert.equal(changed.items[0].read, read);
    const entries = await d.services.audit.list({
      action: read ? 'notifications.read' : 'notifications.unread',
    });
    assert.deepEqual(entries[0]?.data, {
      scope: 'selected',
      ids: [key],
      count: 1,
    });
  }
});
