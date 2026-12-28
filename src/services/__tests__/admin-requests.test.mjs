import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

const text = 'Please approve and merge the open branch. May I have access?';
const orchestrator = {
  by: 'token:orchestrator',
  principal: 'tok_orchestrator',
  agentOnly: true,
};

it('gives an admin’s own request to the orchestrator, whatever it says', async () => {
  await using t = await createTestServices();
  const { requests } = t.services;
  const base = { text, source: /** @type {const} */ ('cli'), kind: 'info' };

  const held = await requests.post({
    ...base,
    kind: 'question',
    fromLabel: 'token:worker',
  });
  assert.equal(held.waitingOn, 'human');

  const own = await requests.post({
    ...base,
    kind: 'question',
    fromLabel: 'cli',
    fromOwner: true,
  });
  assert.equal(own.waitingOn, 'agent');
  await requests.reply(own.id, 'Done.', { ...orchestrator, close: true });
  const closed = await requests.get(own.id);
  assert.equal(closed.status, 'closed');
});

it('hands back a request an earlier version held for a person', async () => {
  await using t = await createTestServices();
  const { requests } = t.services;
  const stuck = await requests.post({
    text,
    source: 'cli',
    fromLabel: 'cli',
    requesterId: 'cli',
  });
  assert.equal(stuck.waitingOn, 'human');

  const restored = await requests.restoreOwed();

  assert.equal(restored, 1);
  const owed = await requests.get(stuck.id);
  assert.equal(owed.waitingOn, 'agent');
});

it('lets whoever escalated a request withdraw the question by closing it', async () => {
  await using t = await createTestServices();
  const { requests, approvals } = t.services;
  const asked = await requests.post({
    text: 'Which branch ships?',
    source: 'mcp',
    fromLabel: 'worker',
    requesterId: 'tok_worker',
  });
  const approval = await requests.escalate(
    asked.id,
    'Ship main?',
    orchestrator
  );

  await assert.rejects(
    requests.close(asked.id, { ...orchestrator, principal: 'tok_other' }),
    { code: 'E_CONFLICT' }
  );
  const closed = await requests.close(asked.id, orchestrator);

  assert.equal(closed.status, 'closed');
  const withdrawn = await approvals.get(approval.ref);
  assert.equal(withdrawn.state, 'cancelled');
});
