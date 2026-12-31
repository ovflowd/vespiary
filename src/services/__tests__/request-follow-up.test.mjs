import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { HumanRequest } from '#services/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

/**
 * A person, and the request their dashboard chat message became.
 *
 * @param {TestServices} t - Services
 * @returns {Promise<{ person: { id: string }, request: HumanRequest,
 * conversationId: string }>} The person, the request and their chat
 */
const askInChat = async t => {
  const { people, requests, webChat } = t.services;
  const person = await people.create({ name: 'Alice', roles: ['owner'] });
  const { id: conversationId } = await webChat.changeConversation(person.id, {
    action: 'create',
    title: 'Release',
  });
  const { message } = await webChat.post({
    personId: person.id,
    conversationId,
    text: 'Ship it?',
    uploadIds: [],
  });
  const request = await requests.post({
    source: 'chat',
    channelId: 'web',
    chatKind: 'dm',
    chatId: `web:${person.id}`,
    personId: person.id,
    fromLabel: 'Alice via Dashboard chat',
    text: 'Ship it?',
  });
  await webChat.linkRequest(person.id, message.id, request.id);

  return { person, request, conversationId };
};

/**
 * @param {TestServices} t - Services
 * @returns {Promise<unknown[]>} The replies the relay would still send
 */
const unsent = t =>
  t.services.requests.undeliveredReplies({
    source: 'chat',
    includeDashboard: true,
  });

for (const driver of DRIVERS) {
  it(`${driver} takes what the requester writes as their next message`, async () => {
    await using t = await createTestServices({ driver });
    const { requests, webChat } = t.services;
    const { person, request, conversationId } = await askInChat(t);
    await requests.recordWake([request]);

    const reply = await requests.reply(request.id, 'Only the docs', {
      by: 'passkey:laptop',
      personId: person.id,
      agentOnly: false,
    });

    const after = await requests.get(request.id);
    assert.equal(after.waitingOn, 'agent');
    assert.equal(after.revision, Number(request.revision) + 1);
    assert.equal(after.repliesSeen, 1);
    assert.equal(after.replies?.[0]?.by, 'passkey:laptop');
    assert.equal(after.replies?.[0]?.deliveredAt, 0);
    assert.equal(reply.deliveredAt, 0);
    const waiting = await unsent(t);
    assert.deepEqual(waiting, []);
    const shown = await webChat.list(person.id, { conversationId });
    assert.deepEqual(
      shown.map(row => [row.direction, row.text, row.requestId]),
      [
        ['in', 'Ship it?', request.id],
        ['in', 'Only the docs', request.id],
      ]
    );
    assert.equal(shown[1]?.receivedAt, null);
    const [event] = t.eventsOf('request.replied');
    assert.equal(event?.data.own, true);
    assert.doesNotMatch(JSON.stringify(event), /Only the docs|web:/u);
  });

  it(`${driver} only stores the reply the requester closes with`, async () => {
    await using t = await createTestServices({ driver });
    const { requests, webChat } = t.services;
    const { person, request } = await askInChat(t);

    await requests.reply(request.id, 'Never mind', {
      by: 'passkey:laptop',
      personId: person.id,
      close: true,
    });

    const after = await requests.get(request.id);
    assert.equal(after.status, 'closed');
    assert.equal(after.waitingOn, 'none');
    assert.equal(after.revision, request.revision);
    const waiting = await unsent(t);
    assert.deepEqual(waiting, []);
    const shown = await webChat.list(person.id);
    assert.equal(shown.length, 1);
  });

  it(`${driver} answers the request when anyone else replies`, async () => {
    await using t = await createTestServices({ driver });
    const { requests, people, webChat } = t.services;
    const { person, request } = await askInChat(t);
    const other = await people.create({ name: 'Bob', roles: ['owner'] });
    const actors = [
      { by: 'passkey:bob', personId: other.id, agentOnly: false },
      { by: 'orchestrator', principal: 'orchestrator', agentOnly: true },
      { by: 'token:job', principal: person.id, agentOnly: true },
      { by: 'cli', principal: 'cli', agentOnly: false },
    ];

    for (const actor of actors) {
      await requests.reply(request.id, `From ${actor.by}`, actor);
    }

    const after = await requests.get(request.id);
    assert.equal(after.waitingOn, 'none');
    assert.equal(after.revision, request.revision);
    const waiting = await unsent(t);
    assert.equal(waiting.length, actors.length);
    const shown = await webChat.list(person.id);
    assert.equal(shown.length, 1);
  });

  it(`${driver} shows nothing in a chat the requester deleted`, async () => {
    await using t = await createTestServices({ driver });
    const { requests, webChat } = t.services;
    const { person, request, conversationId } = await askInChat(t);
    await webChat.changeConversation(person.id, {
      action: 'delete',
      conversationId,
    });

    await requests.reply(request.id, 'Still there?', {
      by: 'passkey:laptop',
      personId: person.id,
    });

    const after = await requests.get(request.id);
    assert.equal(after.waitingOn, 'agent');
    const shown = await webChat.list(person.id);
    assert.deepEqual(shown, []);
  });

  it(`${driver} lets their reply answer what a program posted for them`, async () => {
    await using t = await createTestServices({ driver });
    const { requests, people } = t.services;
    const person = await people.create({ name: 'Alice', roles: ['owner'] });
    const request = await requests.post({
      source: 'mcp',
      personId: person.id,
      fromLabel: 'coding agent',
      text: 'Which option?',
    });

    await requests.reply(request.id, 'The second', {
      by: 'passkey:laptop',
      personId: person.id,
      present: true,
      agentOnly: false,
    });

    const after = await requests.get(request.id);
    assert.equal(after.waitingOn, 'none');
    assert.equal(after.replies?.[0]?.deliveredAt, null);
  });

  it(`${driver} says who wrote at the dashboard`, async () => {
    await using t = await createTestServices({ driver });
    const { requests } = t.services;
    const { person, request } = await askInChat(t);
    const actor = { by: 'token:script', personId: person.id };

    await requests.reply(request.id, 'By a token', actor);
    await requests.reply(request.id, 'By hand', { ...actor, present: true });

    const events = t.eventsOf('request.replied');
    assert.deepEqual(
      events.map(event => event.data.present),
      [undefined, true]
    );
  });

  for (const action of /** @type {const} */ (['reply', 'close'])) {
    it(`${driver} refuses a ${action} once while the orchestrator has not heard the requester`, async () => {
      await using t = await createTestServices({ driver });
      const { requests } = t.services;
      const { person, request } = await askInChat(t);
      await requests.recordWake([request]);
      await requests.reply(request.id, 'Wait, the docs too', {
        by: 'passkey:laptop',
        personId: person.id,
      });
      const orchestrator = { by: 'orchestrator', agentOnly: true };
      /** @returns {Promise<unknown>} The orchestrator's answer */
      const answer = () =>
        action === 'reply'
          ? requests.reply(request.id, 'Shipped', orchestrator)
          : requests.close(request.id, orchestrator);

      await assert.rejects(answer, { code: 'E_CONFLICT' });
      const refused = await requests.get(request.id);
      await answer();

      assert.equal(refused.waitingOn, 'agent');
      assert.equal(refused.status, 'open');
      const after = await requests.get(request.id);
      assert.equal(after.waitingOn, 'none');
    });
  }

  it(`${driver} takes the answer at once when the orchestrator was told`, async () => {
    await using t = await createTestServices({ driver });
    const { requests } = t.services;
    const { person, request } = await askInChat(t);
    await requests.reply(request.id, 'Also the docs', {
      by: 'passkey:laptop',
      personId: person.id,
    });
    const told = await requests.get(request.id);
    await requests.recordWake([told]);

    await requests.reply(request.id, 'Done', {
      by: 'orchestrator',
      agentOnly: true,
    });

    const after = await requests.get(request.id);
    assert.equal(after.waitingOn, 'none');
  });

  for (const way of /** @type {const} */ (['approval', 'person', 'decision'])) {
    it(`${driver} hands a request on as an ${way} only after hearing the requester`, async () => {
      await using t = await createTestServices({ driver });
      const { requests, approvals } = t.services;
      const { person, request } = await askInChat(t);
      const asked = await requests.post({
        source: 'web',
        fromLabel: 'Alice',
        personId: person.id,
        requesterId: person.id,
        text: 'Ship the docs?',
      });
      await requests.recordWake([request, asked]);
      await requests.reply(asked.id, 'STOP, do not', {
        by: 'passkey:laptop',
        personId: person.id,
      });
      const actor = { by: 'orchestrator' };
      const handOn = {
        /** @returns {Promise<unknown>} A yes or no for the owners */
        approval: () => requests.escalate(asked.id, 'Ship?', actor),
        /** @returns {Promise<unknown>} A question for a person */
        person: () => requests.handOff(asked.id, 'Which?', actor),
        /** @returns {Promise<unknown>} A decision linked to it */
        decision: () =>
          approvals.createDecision(
            {
              title: 'Ship the docs?',
              context: 'The release is ready.',
              options: [
                { label: 'Yes', consequence: 'It ships.' },
                { label: 'No', consequence: 'It waits.' },
              ],
              work_ref: asked.id,
            },
            actor
          ),
      }[way];

      await assert.rejects(handOn, { code: 'E_CONFLICT' });
      const refused = await requests.get(asked.id);
      await handOn();

      assert.equal(refused.waitingOn, 'agent');
      const after = await requests.get(asked.id);
      assert.equal(after.waitingOn, 'human');
    });
  }

  it(`${driver} knows the newest reply when clocks differ`, async () => {
    await using t = await createTestServices({ driver });
    const { requests } = t.services;
    const { person, request } = await askInChat(t);
    await requests.reply(request.id, 'On it, more soon', {
      by: 'orchestrator',
      agentOnly: true,
    });
    t.clock.advance(-1000);

    await requests.reply(request.id, 'STOP', {
      by: 'passkey:laptop',
      personId: person.id,
    });

    await assert.rejects(
      requests.close(request.id, { by: 'orchestrator', agentOnly: true }),
      { code: 'E_CONFLICT' }
    );
  });
}
