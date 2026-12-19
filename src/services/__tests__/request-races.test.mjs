import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @param {Promise<unknown>[]} attempts */
const oneWinner = async attempts => {
  const results = await Promise.allSettled(attempts);
  const losers = results.filter(result => result.status === 'rejected');
  assert.equal(losers.length, attempts.length - 1);
  for (const loser of losers) {
    assert.equal(loser.reason.code, 'E_CONFLICT');
  }
};

for (const driver of DRIVERS) {
  it(`${driver} records only the winning close and reopen`, async () => {
    await using t = await createTestServices({ driver });
    const { requests } = t.services;
    const { id } = await requests.post({
      source: 'web',
      fromLabel: 'Alice',
      text: 'deploy',
    });
    await oneWinner([
      requests.reply(id, 'done', { by: 'agent', close: true }),
      requests.close(id, { by: 'alice' }),
      requests.close(id, { by: 'bob' }),
    ]);
    const closed = await requests.get(id);
    const events = t.eventsOf('request.closed');
    assert.equal(events.length, 1);
    assert.equal(closed.closedBy, events[0]?.data.by);
    assert.equal(closed.closedAt, t.clock.now());
    assert.equal(closed.replies?.length, closed.closedBy === 'agent' ? 1 : 0);

    await oneWinner([
      requests.reopen(id, { by: 'alice' }),
      requests.reopen(id, { by: 'bob' }),
    ]);
    assert.equal(t.eventsOf('request.reopened').length, 1);
    const reopened = await requests.get(id);
    assert.equal(reopened.status, 'open');
  });

  it(`${driver} scopes repeated platform ids to the channel and conversation`, async () => {
    await using t = await createTestServices({ driver });
    const { requests } = t.services;
    const chat = {
      source: /** @type {const} */ ('chat'),
      chatKind: /** @type {const} */ ('group'),
      chatId: 'room',
      fromLabel: 'Alice',
      text: 'question',
    };
    for (const channelId of ['first', 'second']) {
      const parent = await requests.post({ ...chat, channelId });
      const reply = await requests.reply(parent.id, 'answer', {
        by: 'bot',
        close: true,
      });
      await requests.markDelivered(reply.id, '42');
      const child = await requests.post({
        ...chat,
        channelId,
        quotedMessageId: '42',
      });
      assert.equal(child.parentRequestId, parent.id);
    }
    const unrelated = await requests.post({
      ...chat,
      channelId: 'third',
      quotedMessageId: '42',
    });
    assert.equal(unrelated.parentRequestId, null);
  });
}
