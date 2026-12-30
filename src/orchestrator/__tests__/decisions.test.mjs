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
/** @import { TestServices } from '#test/types.d.ts' */

/** @param {TestServices} t - Services
 * @returns {OrchestratorRuntime} What detection reads of a runtime */
const speaker = t =>
  /** @type {OrchestratorRuntime} */ (
    /** @type {unknown} */ ({
      id: 'main',
      identity: { actor: 'token:orchestrator' },
      services: t.services,
      clock: t.clock,
      log: console,
      kvGet: (/** @type {string} */ key) =>
        t.services.kv.get('orchestrator', key),
      kvSet: (/** @type {string} */ key, /** @type {unknown} */ value) =>
        t.services.kv.set('orchestrator', key, value),
    })
  );

/** @param {TestServices} t - Services
 * @returns {ReturnType<TestServices['services']['requests']['list']>} Questions
 * of the orchestrator that wait for a person */
const asked = t =>
  t.services.requests.list({ status: 'open', waitingOn: 'human' });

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

it('asks a missed question as a request, once while it waits', async () => {
  await using t = await createTestServices();
  const { requests, approvals } = t.services;
  const runtime = speaker(t);
  const reply = {
    text: 'Extend the usage refresh review cap by one round?',
    turn: 'turn-1',
  };
  await detectDecision(runtime, reply);
  const [first] = await asked(t);
  assert.ok(first);
  assert.equal(first.kind, 'question');
  assert.equal(first.text, reply.text);
  await detectDecision(runtime, { ...reply, turn: 'turn-2' });
  const waiting = await asked(t);
  assert.equal(waiting.length, 1);
  const open = await approvals.pending();
  assert.deepEqual(open, []);

  await requests.reply(first.id, 'Yes', { by: 'Owner', agentOnly: false });
  const answered = await requests.get(first.id);
  assert.equal(answered.waitingOn, 'agent');
  await requests.close(first.id, { by: 'token:orchestrator' });
  // A restart forgets what it saw, and the screen still shows the question.
  runtime.lastDetectedDecision = '';
  await detectDecision(runtime, { ...reply, turn: 'turn-2' });
  const none = await asked(t);
  assert.deepEqual(none, []);
  await detectDecision(runtime, { ...reply, turn: 'turn-3' });
  const again = await asked(t);
  assert.equal(again.length, 1);
  // Nobody answered for a day, so it no longer holds back a new one.
  t.clock.advance(86_400_000);
  await detectDecision(runtime, { ...reply, turn: 'turn-4' });
  const both = await asked(t);
  assert.equal(both.length, 2);
});

it('leaves a plain question for a requester alone but asks an owner question at the end of a turn', async () => {
  await using t = await createTestServices();
  await t.services.people.create({ name: 'Alice Smith', roles: ['owner'] });
  await t.services.people.create({ name: 'Bob', roles: ['member'] });
  const runtime = speaker(t);
  await detectDecision(runtime, {
    text: 'I replied to the requester.\n\nBob, which environment did you deploy to?',
    turn: 'turn-1',
  });
  const none = await asked(t);
  assert.deepEqual(none, []);
  await detectDecision(runtime, {
    text: 'The checks are green.\n\nAlice, which of the two branches should win?',
    turn: 'turn-2',
  });
  const [filed] = await asked(t);
  assert.ok(filed);
});

it('asks an owner question while its own proposal of checks waits', async () => {
  await using t = await createTestServices();
  const { approvals } = t.services;
  const runtime = speaker(t);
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
    { by: runtime.identity.actor, proposal: true }
  );
  await detectDecision(runtime, {
    text: 'The checks are green.\n\nShould I land the tested commit?',
    turn: 'turn-1',
  });
  const questions = await asked(t);
  assert.equal(questions.length, 1);
});

it('copies no reply into the question while an owner may not read a private chat', async () => {
  await using t = await createTestServices();
  const runtime = speaker(t);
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

  const [filed] = await asked(t);
  assert.ok(filed);
  assert.doesNotMatch(JSON.stringify(filed), /salary/u);
});

it('copies no reply into the question while a member may not read the owner’s private chat', async () => {
  await using t = await createTestServices();
  const runtime = speaker(t);
  const owner = await t.services.people.create({
    name: 'Olga',
    roles: ['owner'],
  });
  await t.services.people.create({ name: 'Max', roles: ['member'] });
  await t.services.requests.post({
    title: 'Dashboard dm from Olga',
    text: 'my salary',
    source: 'chat',
    channelId: 'web',
    chatKind: 'dm',
    chatId: owner.id,
    personId: owner.id,
    fromLabel: 'Olga via Dashboard',
  });

  await detectDecision(runtime, {
    text: 'Olga wrote about salary. Should I raise it?',
    turn: 'turn-1',
  });

  const [filed] = await asked(t);
  assert.ok(filed);
  assert.doesNotMatch(JSON.stringify(filed), /salary/u);
});

it('copies no reply into the question while a token of no person reads it', async () => {
  await using t = await createTestServices();
  const runtime = speaker(t);
  const owner = await t.services.people.create({
    name: 'Olga',
    roles: ['owner'],
  });
  await t.services.tokens.create({
    label: 'wall screen',
    role: 'observer',
    // As the dashboard made them before 0.3.0: hers, but it reads as nobody.
    ownerId: owner.id,
  });
  await t.services.requests.post({
    title: 'Dashboard dm from Olga',
    text: 'my salary',
    source: 'chat',
    channelId: 'web',
    chatKind: 'dm',
    chatId: owner.id,
    personId: owner.id,
    fromLabel: 'Olga via Dashboard',
  });

  await detectDecision(runtime, {
    text: 'Olga wrote about salary. Should I raise it?',
    turn: 'turn-1',
  });

  const [filed] = await asked(t);
  assert.ok(filed);
  assert.doesNotMatch(JSON.stringify(filed), /salary/u);
});
