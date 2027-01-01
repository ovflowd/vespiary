import assert from 'node:assert/strict';
import { it } from 'node:test';

import { deliverySchema } from '#services/notifications.mjs';
import { StoreAway } from '#store/errors.mjs';
import { waitUntil } from '#test/wait.mjs';

import { deliveryFilter, deliveryStatus } from '../notification-delivery.mjs';
import { createHarness } from './fixtures/harness.mjs';
import { linkChat } from './fixtures/link-chat.mjs';

it('routes a private channel test only to the signed-in person', async () => {
  const h = await createHarness({ messaging: { web: { enabled: true } } });
  try {
    const { services, clock, hub } = h;
    const alice = await services.people.get('Alice');
    const bob = await services.people.get('Bob');
    const state = await deliveryStatus(services, alice.id, {
      channel: 'web',
      now: clock.now(),
    });
    assert.deepEqual(state.connected, ['web']);
    await hub.drainOutbox();
    const mine = await services.webChat.list(alice.id);
    const others = await services.webChat.list(bob.id);
    assert.match(mine[0].text, /Test notification/);
    assert.deepEqual(others, []);
    assert.deepEqual(h.sent(), []);
  } finally {
    await h.stop();
  }
});

it('follows a saved setting although the database is away when it hears of it', async t => {
  const h = await createHarness({});
  try {
    const { settings } = h.services;
    const { reactions } = h.hub.messagingSettings().approvals;
    t.mock.method(
      settings,
      'get',
      async () => {
        throw new StoreAway(new Error('read ECONNRESET'));
      },
      { times: 1 }
    );

    await settings.update('messaging', {
      approvals: { reactions: !reactions },
    });

    await waitUntil(
      () => h.hub.messagingSettings().approvals.reactions !== reactions,
      { what: 'the hub to have the setting' }
    );
  } finally {
    await h.stop();
  }
});

it('applies severity per kind and optional critical overrides across midnight', () => {
  const legacy = deliverySchema.parse({
    action: 'delivery',
    kinds: ['job', 'security'],
    channels: ['web'],
    start: 22,
    end: 7,
  });
  const now = Date.UTC(2026, 1, 1, 22, 10);
  const job = { kind: 'job', severity: 'warning' };
  const critical = { ...job, severity: 'critical' };
  assert.ok(!deliveryFilter(legacy, now)(critical));
  const prefs = deliverySchema.parse({
    ...legacy,
    startMinute: 15,
    onlyCritical: ['job'],
    allowCritical: true,
  });
  const before = deliveryFilter(prefs, now);
  assert.ok(!before(job));
  assert.ok(before({ ...job, kind: 'security' }));
  const during = deliveryFilter(prefs, now + 300000);
  assert.ok(during(critical));
  assert.ok(!during({ ...job, kind: 'security' }));
  assert.ok(!during({ ...critical, kind: 'node' }));
  assert.ok(!deliverySchema.safeParse({ ...prefs, endMinute: 60 }).success);
});

it('pins test messages to one bot and rechecks DM proof at send time', async () => {
  const h = await createHarness({
    channels: [
      {
        id: 'tg',
        platform: 'telegram',
        secrets: { botToken: '123:abc' },
        group: '-100123',
      },
      {
        id: 'dc',
        platform: 'discord',
        secrets: { botToken: 'mock' },
        group: '123456789012345678',
      },
    ],
  });
  try {
    const { services, clock, hub } = h;
    const person = await services.people.get('Bob');
    for (const [channel, from, chatId] of [
      ['tg', '456', '456'],
      ['dc', '789', '123'],
    ]) {
      await linkChat(h, person.id, channel, { from, chatId });
      h.sent(channel).length = 0;
    }
    await deliveryStatus(services, person.id, {
      channel: 'discord',
      now: clock.now(),
    });
    await hub.drainOutbox();
    assert.deepEqual(
      h.sent('dc').map(item => item.type),
      ['dm']
    );
    assert.deepEqual(h.sent('tg'), []);
    await deliveryStatus(services, person.id, {
      channel: 'telegram',
      now: clock.now(),
    });
    await services.people.unlink(person.id, 'telegram', '456');
    await services.people.link(person.id, 'telegram', '456');
    await hub.drainOutbox();
    assert.deepEqual(h.sent('tg'), []);
    assert.equal(h.sent('dc').length, 1);
  } finally {
    await h.stop();
  }
});
