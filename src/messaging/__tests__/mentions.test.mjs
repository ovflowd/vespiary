import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { OUTBOX_NAMESPACE } from '../constants.mjs';
import { notifyMentions } from '../mentions.mjs';

it('queues one private, scoped notice without copying message contents', async () => {
  await using fixture = await createTestServices();
  const { services, clock } = fixture;
  const target = await services.people.create({
    name: 'Recipient',
    roles: ['member'],
  });
  const sender = await services.people.create({
    name: 'Author',
    roles: ['owner'],
  });
  await notifyMentions(
    { services, clock },
    `@${sender.id} secret @${target.id} @${target.id}`,
    sender.id,
    'p_test'
  );
  const keys = await services.kv.keys(OUTBOX_NAMESPACE);
  assert.equal(keys.length, 1);
  const event = await services.kv.get(OUTBOX_NAMESPACE, keys[0]);
  assert.deepEqual(event.message.recipientIds, [target.id]);
  assert.equal(event.message.projectId, 'p_test');
  assert.equal(event.message.dm, true);
  assert.doesNotMatch(event.message.text, /secret/);
});
