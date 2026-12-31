import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
beforeEach(async () => {
  t = await createTestServices();
});
afterEach(() => t.cleanup());

describe('requests service', () => {
  it('posts, replies, closes and finds requests by who asked', async () => {
    const posted = await t.services.requests.post({
      text: 'Please deploy the docs\nwith the new theme',
      source: 'chat',
      channelId: 'wa',
      chatKind: 'dm',
      chatId: '+351',
      personId: 'pe_1',
      fromLabel: 'Alice',
      priority: 5,
    });
    // A private chat's title never takes its words.
    assert.equal(posted.title, 'Private chat');
    assert.equal(posted.status, 'open');
    assert.deepEqual(posted.replies, []);
    const agent = await t.services.requests.post({
      text: 'need a key',
      source: 'mcp',
      fromLabel: 'agent',
      sessionId: 's1',
    });
    assert.equal(agent.title, 'need a key');

    const second = await t.services.requests.list({ offset: 1, limit: 1 });
    assert.deepEqual(
      second.map(row => row.id),
      [posted.id]
    );
    const total = await t.services.requests.count({
      status: 'open',
      offset: 1,
      limit: 1,
    });
    assert.equal(total, 2);
    const ownCount = await t.services.requests.count({ personId: 'pe_1' });
    assert.equal(ownCount, 1);
    const earlier = await t.services.requests.list({
      status: 'open',
      before: agent.id,
      limit: 1,
    });
    assert.deepEqual(
      earlier.map(row => row.id),
      [posted.id]
    );
    const open = await t.services.requests.listOpen();
    assert.deepEqual(
      open.map(item => item.id),
      [posted.id, agent.id]
    );

    t.clock.advance(1000);
    const reply = await t.services.requests.reply(posted.id, 'on it', {
      by: 'orchestrator',
    });
    assert.equal(reply.deliveredAt, null);
    const [replied] = t.eventsOf('request.replied');
    assert.deepEqual(
      {
        channelId: replied?.data.channelId,
        chatKind: replied?.data.chatKind,
      },
      { channelId: 'wa', chatKind: 'dm' }
    );
    const undelivered = await t.services.requests.undeliveredReplies();
    assert.equal(undelivered.length, 1);
    assert.equal(undelivered[0]?.chatId, '+351');
    await t.services.requests.markDelivered(reply.id);
    const delivered = await t.services.requests.undeliveredReplies();
    assert.equal(delivered.length, 0);

    await t.services.requests.reply(posted.id, 'done', {
      by: 'orchestrator',
      close: true,
    });
    const closed = await t.services.requests.get(posted.id);
    assert.equal(closed.status, 'closed');
    assert.deepEqual(
      closed.replies?.map(item => item.text),
      ['on it', 'done']
    );
    assert.equal(t.eventsOf('request.closed').length, 1);
    await assert.rejects(t.services.requests.close(posted.id, { by: 'x' }), {
      code: 'E_CONFLICT',
    });

    const mine = await t.services.requests.mine({ sessionId: 's1' });
    assert.deepEqual(
      mine.map(item => item.id),
      [agent.id]
    );
    await assert.rejects(t.services.requests.mine({}), { code: 'E_INVALID' });
    const count = await t.services.requests.countOpen();
    assert.equal(count, 1);
  });

  it('keeps replies marked seen when an older read finishes later', async () => {
    const { requests } = t.services;
    const { id } = await requests.post({
      text: 'deploy',
      source: 'mcp',
      fromLabel: 'agent',
    });
    await requests.reply(id, 'on it', { by: 'orchestrator' });
    await requests.reply(id, 'done', { by: 'orchestrator' });
    await requests.markRepliesSeen(id, 2);
    await requests.markRepliesSeen(id, 1);
    const request = await requests.get(id);
    assert.equal(request.repliesSeen, 2);
  });

  it('rejects replies until the request is reopened', async () => {
    const posted = await t.services.requests.post({
      text: 'deploy',
      source: 'web',
      fromLabel: 'a',
    });
    assert.equal(posted.closedAt, null);
    t.clock.advance(1000);
    await t.services.requests.close(posted.id, { by: 'owner' });
    const closed = await t.services.requests.get(posted.id);
    assert.equal(closed.closedBy, 'owner');
    assert.equal(closed.closedAt, t.clock.now());

    t.clock.advance(1000);
    for (const close of [false, true]) {
      await assert.rejects(
        t.services.requests.reply(posted.id, 'one more thing', {
          by: 'other',
          close,
        }),
        {
          code: 'E_CONFLICT',
          message:
            'the request is closed. An admin or orchestrator can reopen it before you reply',
        }
      );
    }
    const unchanged = await t.services.requests.get(posted.id);
    assert.deepEqual(unchanged, closed);
    assert.equal(t.eventsOf('request.replied').length, 0);
    assert.equal(t.eventsOf('request.closed').length, 1);

    const reopened = await t.services.requests.reopen(posted.id, {
      by: 'owner',
    });
    assert.equal(reopened.status, 'open');
    assert.equal(reopened.closedAt, null);
    assert.equal(reopened.closedBy, null);
    assert.deepEqual(t.eventsOf('request.reopened')[0]?.data, {
      requestId: posted.id,
      by: 'owner',
      waitingOn: 'agent',
    });
    await assert.rejects(t.services.requests.reopen(posted.id, { by: 'x' }), {
      code: 'E_CONFLICT',
    });
    await assert.rejects(t.services.requests.reopen('rq_none', { by: 'x' }), {
      code: 'E_NOT_FOUND',
    });

    await t.services.requests.reply(posted.id, 'done', {
      by: 'orchestrator',
      close: true,
    });
    const again = await t.services.requests.get(posted.id);
    assert.equal(again.closedBy, 'orchestrator');
  });

  it('lists open requests nobody answered for a while', async () => {
    const old = await t.services.requests.post({
      text: 'old',
      source: 'web',
      fromLabel: 'a',
    });
    t.clock.advance(10 * 60_000);
    await t.services.requests.post({
      text: 'new',
      source: 'web',
      fromLabel: 'a',
    });
    const answered = await t.services.requests.post({
      text: 'answered',
      source: 'web',
      fromLabel: 'a',
    });
    t.clock.advance(1000);
    await t.services.requests.reply(answered.id, 'ok', { by: 'o' });
    const stale = await t.services.requests.unanswered(5 * 60_000);
    assert.deepEqual(
      stale.map(item => item.id),
      [old.id]
    );
  });
});
