import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createCodexAdapter } from '#providers/codex/index.mjs';
import { createTestServices } from '#test/services.mjs';

import {
  detectDecision,
  finalPaneReply,
  ownerQuestion,
} from '../decisions.mjs';
import { nudgeText } from '../messages.mjs';
/** @import { OrchestratorRuntime } from '../runtime.mjs' */

it('detects an unresolved decision at the end of the assistant turn', () => {
  for (const text of [
    'The checks are green. Extend the usage refresh review cap by one round?',
    'The checks are green.\n\nShould I land the tested commit?',
    'Your decision is needed before release.',
    'Waiting for the owner.',
    'Owner, which of the two branches should win?',
  ]) {
    assert.ok(ownerQuestion(text), text);
  }
  for (const text of [
    'What should we do? I filed a decision in Approvals.',
    '> Should I land?',
    'The test covers the string:\n\n```text\nShould I land?\n```',
    'Still waiting for the checks to pass.',
    'Release pending. The issue is parked.',
    'Queue summary: two entries waiting for the owner. Checks running.',
    'The release is waiting for your decision.',
    'Waiting for the owner to sign in.',
    'Recorded your decision and resumed the queue.',
    '[tool decision_request]',
    'Which environment did you deploy to?',
    'Can you share the failing log?',
    'What error do you see?',
    'Waiting for you to confirm the version.',
  ]) {
    assert.equal(ownerQuestion(text), null, text);
  }
});

it('knows the owners by name', () => {
  for (const text of [
    'Waiting for Zoé.',
    "The checks are green. Waiting for zoé's approval.",
    'Zoé, which of the two branches should win?',
    'Waiting for J. R. to decide.',
  ]) {
    assert.ok(ownerQuestion(text, ['Zoé', 'J. R.']), text);
    assert.equal(ownerQuestion(text), null, text);
  }
  assert.equal(ownerQuestion('Waiting for Zoéline.', ['Zoé']), null);
});

it('finds the question a Codex reply ends with above its completion row', () => {
  for (const done of [
    '  Worked for 12s',
    `─ Worked for 1m 02s ${'─'.repeat(40)}`,
  ]) {
    const pane = [
      '› help',
      '',
      '• The checks are green.',
      '',
      '  Can I merge?',
      '',
      done,
      '',
      '› Ask Codex to do anything',
      '',
      '  ? for shortcuts      98% context left',
    ].join('\n');
    const { text } = finalPaneReply(pane, createCodexAdapter());
    assert.equal(ownerQuestion(text), 'Can I merge?', done);
  }
});

it('includes the chosen option and note in the orchestrator wake', () => {
  const wake = nudgeText({
    jobs: [],
    requests: [],
    approvals: [
      {
        state: 'approved',
        ref: 'K7Q2',
        summary: 'Release window',
        decision: true,
        choice: 'Tuesday',
        note: 'After the freeze.',
      },
    ],
  });
  assert.match(wake, /"choice":"Tuesday","note":"After the freeze\."/u);
});

it('files a missed question once per completed turn and records its origin', async () => {
  await using t = await createTestServices();
  const identity = { actor: 'token:orchestrator' };
  const runtime = /** @type {OrchestratorRuntime} */ (
    /** @type {unknown} */ ({
      id: 'main',
      identity,
      services: t.services,
      log: console,
      kvSet: (/** @type {string} */ key, /** @type {unknown} */ value) =>
        t.services.kv.set('orchestrator', key, value),
    })
  );
  const reply = {
    text: 'Extend the usage refresh review cap by one round?',
    turn: 'turn-1',
  };
  await detectDecision(runtime, reply);
  const [first] = await t.services.approvals.pending();
  assert.ok(first);
  assert.equal(first.detail.detected, true);
  assert.equal(first.detail.context, reply.text);

  await t.services.approvals.cancel(first.ref, { by: 'Owner' });
  await detectDecision(runtime, reply);
  const pending = await t.services.approvals.pending();
  assert.deepEqual(pending, []);

  await detectDecision(runtime, { ...reply, turn: 'turn-2' });
  const [second] = await t.services.approvals.pending();
  assert.notEqual(second?.ref, first.ref);
});

it('leaves a plain question for a requester alone but files an owner question at the end of a turn', async () => {
  await using t = await createTestServices();
  await t.services.people.create({ name: 'Alice Smith', roles: ['owner'] });
  await t.services.people.create({ name: 'Bob', roles: ['member'] });
  const runtime = /** @type {OrchestratorRuntime} */ (
    /** @type {unknown} */ ({
      id: 'main',
      identity: { actor: 'token:orchestrator' },
      services: t.services,
      log: console,
      kvSet: (/** @type {string} */ key, /** @type {unknown} */ value) =>
        t.services.kv.set('orchestrator', key, value),
    })
  );
  await detectDecision(runtime, {
    text: 'I replied to the requester.\n\nBob, which environment did you deploy to?',
    turn: 'turn-1',
  });
  const none = await t.services.approvals.pending();
  assert.deepEqual(none, []);
  await detectDecision(runtime, {
    text: 'The checks are green.\n\nAlice, which of the two branches should win?',
    turn: 'turn-2',
  });
  const [filed] = await t.services.approvals.pending();
  assert.ok(filed);
  assert.equal(filed.detail.detected, true);
});

it('files an owner question while its own proposal of checks waits', async () => {
  await using t = await createTestServices();
  const { approvals, kv } = t.services;
  const identity = { actor: 'token:orchestrator' };
  const runtime = /** @type {OrchestratorRuntime} */ (
    /** @type {unknown} */ ({
      id: 'main',
      identity,
      services: t.services,
      log: console,
      kvSet: (/** @type {string} */ key, /** @type {unknown} */ value) =>
        kv.set('orchestrator', key, value),
    })
  );
  await approvals.createDecision(
    {
      title: 'Add checks to demo',
      context: 'An agent asks.',
      options: [
        {
          label: 'Add checks',
          consequence: 'They run.',
          action: {
            type: 'add_checks',
            project: 'p_demo',
            commands: [['npm', 'test']],
            source: 'AGENTS.md',
          },
        },
        { label: 'No', consequence: 'Nothing changes.' },
      ],
    },
    { by: identity.actor, proposal: true }
  );
  await detectDecision(runtime, {
    text: 'The checks are green.\n\nShould I land the tested commit?',
    turn: 'turn-1',
  });
  const pending = await approvals.pending();
  assert.deepEqual(
    pending.map(({ detail }) => detail.detected),
    [false, true]
  );
});

it('copies no reply into an approval while an owner may not read a private chat', async () => {
  await using t = await createTestServices();
  const runtime = /** @type {OrchestratorRuntime} */ (
    /** @type {unknown} */ ({
      id: 'main',
      identity: { actor: 'token:orchestrator' },
      services: t.services,
      log: console,
      kvSet: (/** @type {string} */ key, /** @type {unknown} */ value) =>
        t.services.kv.set('orchestrator', key, value),
    })
  );
  await t.services.requests.post({
    title: 'Dashboard dm from Vera',
    text: 'my salary',
    source: 'chat',
    channelId: 'web',
    chatKind: 'dm',
    chatId: 'vera',
    personId: 'vera',
    fromLabel: 'Vera via Dashboard',
  });

  await detectDecision(runtime, {
    text: 'Vera wrote about salary. Should I raise it?',
    turn: 'turn-1',
  });

  const [filed] = await t.services.approvals.pending();
  assert.doesNotMatch(JSON.stringify(filed), /salary/u);
});
