import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { deliverySchema } from '#services/notifications.mjs';

import {
  deliverInbox,
  deliveryFilter,
  deliveryStatus,
} from '../notification-delivery.mjs';
import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';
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

const bots = [
  { id: 'wa', platform: 'whatsapp', group: GROUP },
  {
    id: 'sl',
    platform: 'slack',
    secrets: { botToken: 'test', appToken: 'xapp-fake' },
  },
];

for (const [platform, channel, from, chatId, wrong] of /** @type {const} */ ([
  [
    'whatsapp',
    'wa',
    PHONES.alice,
    `${PHONES.alice}@s.whatsapp.net`,
    `${PHONES.bob}@s.whatsapp.net`,
  ],
  [
    'whatsapp',
    'wa',
    PHONES.bob,
    `${PHONES.bob}@s.whatsapp.net`,
    '98765432101234@lid',
  ],
  ['whatsapp', 'wa', '98765432101234@lid', '98765432101234:3@lid', '123@lid'],
  ['slack', 'sl', 'UABC123', 'D123', 'C123'],
])) {
  it(`requires a private link for ${platform} (${from}) and forgets it on unlink`, async t => {
    const h = await createHarness({ channels: bots });
    t.after(() => h.stop());
    const { services, clock, hub } = h;
    const person = await services.people.update(
      from === PHONES.bob ? 'Bob' : 'Alice',
      {
        identities: { [platform]: [from] },
      }
    );
    const test = { channel: platform, now: clock.now() };
    await assert.rejects(
      deliveryStatus(services, person.id, test),
      /Connect this channel/
    );
    const { code } = await services.people.createLinkCode(person.id);
    await h.receive(
      { from, chatKind: 'group', chatId: GROUP, text: `/link ${code}` },
      channel
    );
    await assert.rejects(
      deliveryStatus(services, person.id, test),
      /Connect this channel/
    );
    await linkChat(h, person.id, channel, { from, chatId: wrong });
    await assert.rejects(
      deliveryStatus(services, person.id, test),
      /Connect this channel/
    );
    await linkChat(h, person.id, channel, { from, chatId });
    h.sent(channel).length = 0;
    await deliveryStatus(services, person.id, test);
    await hub.drainOutbox();
    assert.deepEqual(
      h.sent(channel).map(item => item.type === 'dm' && item.to),
      [from]
    );
    await deliveryStatus(services, person.id, test);
    await services.people.unlink(person.id, platform, from);
    await services.people.link(person.id, platform, from);
    await hub.drainOutbox();
    assert.equal(h.sent(channel).length, 1);
    const status = await deliveryStatus(services, person.id);
    assert.ok(status.unconfirmedChats.includes(platform));
  });
}

it('filters and spaces private digests independently while retaining legacy defaults', async t => {
  const h = await createHarness({
    channels: bots,
    messaging: { web: { enabled: true } },
  });
  t.after(() => h.stop());
  const { services, clock, hub } = h;
  const deps = { services, clock, hub, log: createLogger({ level: 'silent' }) };
  const alice = await services.people.get('Alice');
  await linkChat(h, alice.id, 'wa', {
    from: PHONES.alice,
    chatId: `${PHONES.alice}@s.whatsapp.net`,
  });
  await linkChat(h, alice.id, 'sl', { from: 'U123', chatId: 'D123' });
  h.sent('wa').length = 0;
  h.sent('sl').length = 0;
  const prefs = deliverySchema.parse({
    action: 'delivery',
    start: 0,
    end: 0,
    channels: ['whatsapp', 'slack', 'web'],
    kinds: ['request'],
    byChannel: {
      whatsapp: { kinds: ['request'], intervalMinutes: 15 },
      slack: { kinds: ['request'], onlyCritical: ['request'] },
    },
  });
  await services.kv.set('notification-delivery', `person:${alice.id}`, prefs);
  await services.requests.post({
    fromLabel: 'test',
    source: 'cli',
    text: 'Can I have the API key?',
  });
  await deliverInbox(deps);
  const chat = await services.webChat.list(alice.id);
  assert.equal(chat.length, 1);
  assert.deepEqual(h.sent('wa'), []);
  clock.advance(15 * MINUTE_MS);
  await deliverInbox(deps);
  await deliverInbox(deps);
  assert.deepEqual(h.sent('sl'), []);
  assert.equal(h.sent('wa').length, 1);
  const [summary] = h.sent('wa');
  assert.ok(summary.type === 'dm');
  assert.equal(summary.to, PHONES.alice);
  assert.match(summary.text, /^🗂️ .*Digest/);
  const next = {
    ...prefs,
    byChannel: {
      ...prefs.byChannel,
      slack: { kinds: ['request'] },
      whatsapp: { kinds: [] },
    },
  };
  await services.kv.set('notification-delivery', `person:${alice.id}`, next);
  await deliverInbox(deps);
  assert.deepEqual(
    h.sent('sl').map(item => item.type === 'dm' && item.to),
    ['U123']
  );
  for (const byChannel of [
    { group: { kinds: [] } },
    { web: { kinds: ['unknown'] } },
    { slack: { kinds: [], intervalMinutes: -1 } },
  ]) {
    assert.equal(
      deliverySchema.safeParse({ ...prefs, byChannel }).success,
      false
    );
  }
});

it('reports disabled private messages and finds a confirmed second bot', async t => {
  const h = await createHarness({
    channels: [
      { id: 'other', platform: 'whatsapp' },
      bots[0],
      { ...bots[1], dm: false },
    ],
  });
  t.after(() => h.stop());
  const { services, hub, clock } = h;
  const person = await services.people.get('Alice');
  await linkChat(h, person.id, 'wa', {
    from: PHONES.alice,
    chatId: `${PHONES.alice}@s.whatsapp.net`,
  });
  h.sent('wa').length = 0;
  const state = await deliveryStatus(services, person.id, {
    channel: 'whatsapp',
    now: clock.now(),
  });
  assert.deepEqual(state.dmDisabled, ['slack']);
  await hub.drainOutbox();
  assert.deepEqual(h.sent('other'), []);
  assert.deepEqual(
    h.sent('wa').map(item => item.type),
    ['dm']
  );
});

it('keeps the interval across sweeps for reviews with no creation time', async t => {
  const h = await createHarness({ messaging: { web: { enabled: true } } });
  t.after(() => h.stop());
  const { services, clock, hub } = h;
  const person = await services.people.get('Alice');
  const account = await services.accounts.create({
    label: 'daily',
    provider: 'copilot',
    authKind: 'cli_login',
  });
  await services.accounts.ready('copilot', account.id);
  await services.kv.set('notification-delivery', `person:${person.id}`, {
    action: 'delivery',
    channels: ['web'],
    kinds: [],
    start: 0,
    end: 0,
    byChannel: { web: { kinds: ['terms'], intervalMinutes: 60 } },
  });
  const deps = { services, clock, hub, log: createLogger({ level: 'silent' }) };
  await deliverInbox(deps);
  clock.advance(59 * MINUTE_MS);
  await deliverInbox(deps);
  const early = await services.webChat.list(person.id);
  assert.deepEqual(early, []);
  clock.advance(MINUTE_MS);
  await deliverInbox(deps);
  const due = await services.webChat.list(person.id);
  assert.equal(due.length, 1);
});
