import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import {
  deliverySchema,
  inboxOf,
  notifications,
} from '#services/notifications.mjs';
import { createProject } from '#test/services.mjs';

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

const ALICE_LID = '98765432101234@lid';
const BOB_LID = '98765432101235@lid';

for (const [
  platform,
  channel,
  from,
  chatId,
  wrong,
  lid,
] of /** @type {const} */ ([
  ['whatsapp', 'wa', PHONES.alice, ALICE_LID, BOB_LID, ALICE_LID],
  ['whatsapp', 'wa', PHONES.bob, BOB_LID, ALICE_LID, BOB_LID],
  [
    'whatsapp',
    'wa',
    '98765432101234@lid',
    '98765432101234:3@lid',
    '123@lid',
    undefined,
  ],
  ['slack', 'sl', 'UABC123', 'D123', 'C123', undefined],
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
      deliveryStatus(services, person.id, test, hub),
      /Connect this channel/
    );
    const { code } = await services.people.createLinkCode(person.id);
    await h.receive(
      { from, chatKind: 'group', chatId: GROUP, text: `/link ${code}` },
      channel
    );
    await assert.rejects(
      deliveryStatus(services, person.id, test, hub),
      /Connect this channel/
    );
    await linkChat(h, person.id, channel, { from, chatId: wrong, lid });
    await assert.rejects(
      deliveryStatus(services, person.id, test, hub),
      /Connect this channel/
    );
    await linkChat(h, person.id, channel, { from, chatId, lid });
    h.sent(channel).length = 0;
    await deliveryStatus(services, person.id, test, hub);
    await hub.drainOutbox();
    assert.deepEqual(
      h.sent(channel).map(item => item.type === 'dm' && item.to),
      [lid ?? from]
    );
    await deliveryStatus(services, person.id, test, hub);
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
    chatId: ALICE_LID,
    lid: ALICE_LID,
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
  assert.equal(summary.to, ALICE_LID);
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
    chatId: ALICE_LID,
    lid: ALICE_LID,
  });
  h.sent('wa').length = 0;
  const readiness = await deliveryStatus(services, person.id, undefined, hub);
  assert.deepEqual(readiness.dmDisabled, ['slack']);
  const state = await deliveryStatus(
    services,
    person.id,
    {
      channel: 'whatsapp',
      now: clock.now(),
    },
    hub
  );
  assert.deepEqual(state.connected, ['whatsapp']);
  assert.deepEqual(state.dmDisabled, []);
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

/**
 * @param {Awaited<ReturnType<typeof createHarness>>} h - Test instance
 * @param {string} personId - Inbox owner
 * @param {'read'|'dismiss'} action - How to clear the alert
 * @param {string} [key] - Original occurrence when outside the recent window
 */
const clearAlert = async ({ services, clock }, personId, action, key) => {
  const person = await services.people.get(personId, { idOnly: true });
  const { items } = await inboxOf(services, person, clock.now());
  const alertKey = key ?? items.find(item => item.kind === 'alert')?.key;
  assert.ok(alertKey);
  await notifications(
    services,
    {
      person,
      recipientId: personId,
      projectIds: null,
      owner: `person:${personId}`,
      admin: true,
    },
    clock.now(),
    {
      cursor: 0,
      limit: 500,
      change: { action, key: alertKey },
    }
  );
};

/** @param {Awaited<ReturnType<typeof createHarness>>['services']} services - Event log
 * @param {string} text - Hook error text
 * @returns {ReturnType<Awaited<ReturnType<typeof createHarness>>['services']['eventsLog']['append']>} The recorded alert
 */
const hookError = (services, text) =>
  services.eventsLog.append('alert', {
    data: { kind: 'hooks.failed', level: 'error', text },
  });

for (const action of ['unread', 'read', 'dismiss', 'access revoked']) {
  it(`delivers a 24-hour alert according to its current inbox state: ${action}`, async t => {
    const h = await createHarness({ messaging: { web: { enabled: true } } });
    t.after(() => h.stop());
    const { services, clock, hub } = h;
    const person = await services.people.get('Alice');
    const deps = {
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    };
    await services.kv.set('notification-delivery', `person:${person.id}`, {
      action: 'delivery',
      channels: ['web'],
      kinds: [],
      start: 0,
      end: 0,
      byChannel: { web: { kinds: ['alert'], intervalMinutes: 1440 } },
    });
    await hookError(services, 'Hook could not run');
    await deliverInbox(deps);
    clock.advance(1439 * MINUTE_MS);
    if (action === 'read' || action === 'dismiss') {
      await clearAlert(h, person.id, action);
    } else if (action === 'access revoked') {
      await services.people.update('Bob', { roles: ['owner'] });
      await services.people.update(person.id, { roles: ['observer'] });
    }
    await deliverInbox(deps);
    const early = await services.webChat.list(person.id);
    assert.deepEqual(early, []);
    clock.advance(2 * MINUTE_MS);
    await deliverInbox(deps);
    const messages = await services.webChat.list(person.id);
    assert.equal(messages.length, action === 'unread' ? 1 : 0);
    if (action === 'unread') {
      assert.match(messages[0].text, /Hook could not run/);
    }
  });
}

/**
 * Add an occurrence to the source whose recent window the case fills.
 * @param {Awaited<ReturnType<typeof createHarness>>['services']} services - Notice sources
 * @param {{source:string,personId:string,text:string,occurrence?:string,ownerOnly?:boolean}} post - Occurrence to add
 */
const rolloverNotice = async (
  services,
  { source, personId, text, occurrence = 'hooks.failed', ownerOnly }
) => {
  if (source === 'event alert') {
    await services.eventsLog.append('alert', {
      data: { kind: occurrence, level: 'error', text },
    });
    return;
  }
  const progress = source === 'Dashboard progress';
  const heading = occurrence === 'orchestrator.stale' ? occurrence : 'Error';
  await services.webChat.append({
    personId,
    direction: 'out',
    kind: progress ? 'progress' : 'notice',
    text: `**${progress ? 'Progress' : heading}**\n${text}`,
    ownerOnly,
  });
};

/**
 * Record a recovery, then fill the Dashboard activity window before sweeping.
 * @param {Awaited<ReturnType<typeof createHarness>>['services']} services - Notice sources
 * @param {string} personId - Dashboard recipient
 * @param {string} source - Source of the stale alert
 */
const recoverQueuedNotice = async (services, personId, source) => {
  if (source === 'event alert') {
    await services.eventsLog.append('alert', {
      data: {
        kind: 'orchestrator.recovered',
        level: 'info',
        text: 'Recovered',
      },
    });
  } else {
    await services.webChat.append({
      personId,
      direction: 'out',
      kind: 'notice',
      text: '**orchestrator.recovered**\nRecovered',
    });
    // Force the recovery outside the independently paged activity window.
    for (let i = 0; i < 50; i += 1) {
      await services.webChat.append({
        personId,
        direction: 'out',
        kind: 'progress',
        text: `**Progress**\nRecovery context filler ${i}`,
      });
    }
  }
};

for (const [source, newer, interval, states] of /** @type {const} */ ([
  [
    'event alert',
    500,
    15,
    ['unread', 'read', 'dismiss', 'access revoked', 'recovered'],
  ],
  [
    'Dashboard progress',
    50,
    1440,
    ['unread', 'read', 'dismiss', 'access revoked'],
  ],
  ['Dashboard action', 1000, 1440, ['unread', 'recovered']],
])) {
  const sourceKind = source === 'Dashboard progress' ? 'activity' : 'alert';
  const step = (interval === 15 ? 1 : 60) * MINUTE_MS;
  for (const state of states) {
    it(`keeps queued ${source} past ${newer} newer entries: ${state}`, async t => {
      const h = await createHarness({ messaging: { web: { enabled: true } } });
      t.after(() => h.stop());
      const { services, clock, hub } = h;
      const person = await services.people.get('Alice');
      const deps = {
        services,
        clock,
        hub,
        log: createLogger({ level: 'silent' }),
      };
      const name = 'First queued occurrence';
      await services.kv.set('notification-delivery', `person:${person.id}`, {
        action: 'delivery',
        channels: ['web'],
        kinds: [],
        start: 0,
        end: 0,
        byChannel: { web: { kinds: [sourceKind], intervalMinutes: interval } },
      });
      const occurrence =
        state === 'recovered' ? 'orchestrator.stale' : 'hooks.failed';
      await rolloverNotice(services, {
        source,
        personId: person.id,
        occurrence,
        text: name,
        ownerOnly: true,
      });
      const { items } = await inboxOf(services, person, clock.now());
      const first = items.find(row => row.detail === name);
      assert.ok(first);
      await deliverInbox(deps);
      const queueId = `person:${person.id}:web`;
      const pending = await services.kv.get('notification-pending', queueId);
      assert.equal(pending?.[first.key], first.at);
      clock.advance(step);
      if (state === 'recovered') {
        await recoverQueuedNotice(services, person.id, source);
      }
      for (let batch = 0; batch < 2; batch += 1) {
        await services.kv.transaction(async () => {
          for (let i = 0; i < newer / 2; i += 1) {
            await rolloverNotice(services, {
              source,
              personId: person.id,
              text: `Newer entry ${batch}-${i}`,
            });
          }
        });
        await deliverInbox(deps);
        clock.advance(step);
      }
      const rolled = await services.kv.get('notification-pending', queueId);
      assert.equal(
        rolled?.[first.key],
        state === 'recovered' ? undefined : first.at
      );
      if (state === 'read' || state === 'dismiss') {
        await clearAlert(h, person.id, state, first.key);
      } else if (state === 'access revoked') {
        await services.people.update('Bob', { roles: ['owner'] });
        await services.people.update(person.id, { roles: ['member'] });
      }
      clock.advance(interval * MINUTE_MS - 3 * step);
      await deliverInbox(deps);
      const sent = await services.kv.get('notification-sent', queueId);
      const remaining = await services.kv.get('notification-pending', queueId);
      const messages = await services.webChat.list(person.id);
      assert.equal(sent?.includes(first.key) ?? false, state === 'unread');
      assert.equal(remaining?.[first.key], undefined);
      assert.equal(
        messages.some(row => / · .* · First queued occurrence/.test(row.text)),
        state === 'unread'
      );
    });
  }
}

for (const change of [
  'personal quiet hours',
  'instance quiet hours',
  'same alert still unread',
  'same alert after read',
  'same alert after dismiss',
]) {
  it(`keeps the summary deadline with the pending notices: ${change}`, async t => {
    const h = await createHarness({
      messaging: {
        web: { enabled: true },
        ...(change === 'instance quiet hours' && {
          notifications: { quietStart: '00:10', quietEnd: '00:20' },
        }),
      },
    });
    t.after(() => h.stop());
    const { services, clock, hub } = h;
    const person = await services.people.get('Alice');
    const deps = {
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    };
    const muted = change.endsWith('quiet hours');
    const personal = change === 'personal quiet hours';
    const start = new Date(clock.now());
    const quietAt = new Date(start.getTime() + 10 * MINUTE_MS);
    const resumeAt = new Date(start.getTime() + 20 * MINUTE_MS);
    await services.kv.set('notification-delivery', `person:${person.id}`, {
      action: 'delivery',
      channels: ['web'],
      kinds: [],
      start: quietAt.getUTCHours(),
      startMinute: quietAt.getUTCMinutes(),
      end: personal ? resumeAt.getUTCHours() : quietAt.getUTCHours(),
      endMinute: personal ? resumeAt.getUTCMinutes() : quietAt.getUTCMinutes(),
      byChannel: {
        web: { kinds: [muted ? 'terms' : 'alert'], intervalMinutes: 15 },
      },
    });
    if (muted) {
      const account = await services.accounts.create({
        label: 'terms-account',
        provider: 'copilot',
        authKind: 'cli_login',
      });
      await services.accounts.ready('copilot', account.id);
    } else {
      await hookError(services, 'Repeated error');
    }
    await deliverInbox(deps);
    clock.advance(MINUTE_MS);
    if (
      change === 'same alert after read' ||
      change === 'same alert after dismiss'
    ) {
      await clearAlert(
        h,
        person.id,
        change.endsWith('dismiss') ? 'dismiss' : 'read'
      );
    }
    clock.advance(13 * MINUTE_MS);
    if (!muted) {
      await hookError(services, 'Repeated error');
    }
    await deliverInbox(deps);
    clock.advance(MINUTE_MS);
    await deliverInbox(deps);
    const early = await services.webChat.list(person.id);
    if (change === 'same alert still unread') {
      assert.equal(early.length, 1);
      assert.match(early[0].text, /Repeated error/);
      clock.advance(15 * MINUTE_MS);
      await deliverInbox(deps);
      const later = await services.webChat.list(person.id);
      assert.equal(later.length, 1);
      return;
    }
    assert.deepEqual(early, []);
    clock.advance((muted ? 5 : 14) * MINUTE_MS);
    await deliverInbox(deps);
    const messages = await services.webChat.list(person.id);
    assert.equal(messages.length, 1);
    assert.match(messages[0].text, muted ? /terms/i : /Repeated error/);
  });
}

for (const [limit, quietHours] of /** @type {const} */ ([
  ['Dashboard chat count', 'off'],
  ['Discord text', 'off'],
  ['Dashboard chat count', '00:00–00:30'],
  ['Discord text', '00:00–00:30'],
])) {
  it(`puts the oldest due notices first: ${limit}, quiet hours ${quietHours}`, async t => {
    const web = limit === 'Dashboard chat count';
    const channel = web ? 'web' : 'discord';
    const h = await createHarness({
      ...(!web && {
        channels: [
          { id: 'dc', platform: 'discord', secrets: { botToken: 'mock' } },
        ],
      }),
      messaging: {
        web: { enabled: web },
        notifications: {
          defaults: { errors: web ? 'immediate' : '15m' },
          ...(quietHours !== 'off' && {
            quietStart: '00:00',
            quietEnd: '00:30',
          }),
        },
      },
    });
    t.after(() => h.stop());
    const { services, clock, hub } = h;
    const person = await services.people.get('Alice');
    if (!web) {
      await linkChat(h, person.id, 'dc', { from: '456', chatId: '123' });
      h.sent('dc').length = 0;
    }
    const deps = {
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    };
    await services.kv.set('notification-delivery', `person:${person.id}`, {
      action: 'delivery',
      channels: [channel],
      kinds: [],
      start: 0,
      end: 0,
      byChannel: {
        [channel]: { kinds: ['alert'], intervalMinutes: web ? 15 : 0 },
      },
    });
    await hookError(services, 'First error');
    await deliverInbox(deps);
    clock.advance(14 * MINUTE_MS);
    for (let i = 0; i < 10; i += 1) {
      await hookError(services, `New error ${i} ${'x '.repeat(95)}`);
    }
    await deliverInbox(deps);
    clock.advance((quietHours === 'off' ? 1 : 16) * MINUTE_MS);
    await deliverInbox(deps);
    /** @type {{text:string}[]} */
    let messages;
    if (web) {
      messages = await services.webChat.list(person.id);
    } else {
      messages = h.sent('dc').filter(item => item.type === 'dm');
    }
    assert.equal(messages.length, 1);
    const { text } = messages[0];
    assert.ok(text.includes('First error'));
    assert.ok(text.indexOf('First error') < text.indexOf('New error'));
    const count = new Set(text.match(/New error \d+/g)).size;
    if (web) {
      assert.equal(count, 9);
    } else {
      assert.ok(count > 0 && count < 9);
    }
  });
}

for (const [source, channel, links] of /** @type {const} */ ([
  ['job completions', 'web', 0],
  ['Dashboard progress posts', 'web', 0],
  ['job completions', 'discord', 0],
  ['Dashboard progress posts', 'discord', 0],
  ['Dashboard progress posts', 'discord', 4],
])) {
  const capped = channel === 'discord' && source === 'Dashboard progress posts';
  const options = links
    ? { issueBase: `https://example.test/${'project/'.repeat(20)}issues/` }
    : {};
  it(`delivers and retires each distinct digest entry: ${source} on ${channel} with ${links} issue links per entry`, async t => {
    const web = channel === 'web';
    const h = await createHarness({
      ...(!web && {
        channels: [
          {
            id: 'dc',
            platform: 'discord',
            secrets: { botToken: 'mock' },
            options,
          },
        ],
      }),
      messaging: { web: { enabled: true } },
    });
    t.after(() => h.stop());
    const { services, clock, hub } = h;
    const person = await services.people.get('Alice');
    const project = await createProject(services);
    const owner = `person:${person.id}`;
    const id = `${owner}:${channel}`;
    const deps = {
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    };
    if (!web) {
      await linkChat(h, person.id, 'dc', { from: '456', chatId: '123' });
      h.sent('dc').length = 0;
    }
    await services.kv.set('notification-delivery', owner, {
      action: 'delivery',
      channels: [channel],
      kinds: [],
      start: 0,
      end: 0,
      byChannel: { [channel]: { kinds: ['activity'], intervalMinutes: 15 } },
    });
    const status = await deliveryStatus(services, person.id, undefined, hub);
    assert.ok(status.connected.includes(channel));
    const noon = new Date(clock.now());
    noon.setHours(36, 0, 0, 0);
    clock.advance(noon.getTime() - clock.now());
    const firstAt = clock.now();
    const total = 12;
    const refs = Array.from({ length: links }, (_, i) => ` #${100 + i}`).join(
      ''
    );
    for (let i = 0; i < total; i += 1) {
      const title = `Digest item #${i} ${'x'.repeat(160)}${refs} end of item`;
      if (source === 'job completions') {
        await services.queue.enqueue(
          { project: project.id, title, prompt: 'work' },
          { by: 'test' }
        );
        const lease = await services.queue.lease({ nodeId: 'n' });
        assert.ok(lease?.leaseToken);
        await services.queue.complete(lease.id, lease.leaseToken);
      } else {
        await services.webChat.append({
          personId: person.id,
          direction: 'out',
          kind: 'progress',
          text: `**Progress**
${title}`,
        });
      }
      await deliverInbox(deps);
      clock.advance(MINUTE_MS);
    }
    const pending = await services.kv.get('notification-pending', id);
    const keys = Object.entries(pending ?? {})
      .toSorted(([, a], [, b]) => Number(a) - Number(b))
      .map(([key]) => key);
    assert.equal(keys.length, total);
    const previouslySent = await services.kv.get('notification-sent', id);
    assert.equal(previouslySent, undefined);
    clock.advance(firstAt + 15 * MINUTE_MS - clock.now());

    const delivered = [];
    for (let batch = 0; batch < total && delivered.length < total; batch += 1) {
      await deliverInbox(deps);
      /** @type {{text:string}[]} */
      let messages;
      if (web) {
        const history = await services.webChat.list(person.id);
        messages = history.filter(row => row.kind === 'notice');
      } else {
        messages = h.sent('dc').filter(row => row.type === 'dm');
      }
      assert.equal(messages.length, batch + 1);
      const latest = messages.at(-1);
      assert.ok(latest);
      const numbers = [...latest.text.matchAll(/Digest item #(\d+)/g)].map(
        ([, number]) => Number(number)
      );
      if (links) {
        assert.equal(
          [...latest.text.matchAll(/end of item/g)].length,
          numbers.length
        );
        assert.match(latest.text, /https:\/\/example.test\//);
      }
      if (batch === 0) {
        assert.equal(numbers[0], 0);
        if (capped) {
          assert.ok(numbers.length < 10);
        } else {
          assert.equal(numbers.length, 10);
        }
      }
      delivered.push(...numbers);
      assert.equal(new Set(delivered).size, delivered.length);
      /** @type {string[]} */
      const sent = delivered.map(i => keys[i]);
      const sentKeys = await services.kv.get('notification-sent', id);
      const remaining = await services.kv.get('notification-pending', id);
      assert.deepEqual(sentKeys, sent);
      assert.deepEqual(
        remaining ?? {},
        Object.fromEntries(
          Object.entries(pending ?? {}).filter(([key]) => !sent.includes(key))
        )
      );
      clock.advance(15 * MINUTE_MS);
    }
    assert.equal(delivered.length, total);
  });
}

for (const change of [
  'still unread',
  'still unread on the same day',
  'read',
  'dismiss',
  'project access revoked',
]) {
  it(`keeps daily completion deadlines past 50 newer jobs: ${change}`, async t => {
    const h = await createHarness({ messaging: { web: { enabled: true } } });
    t.after(() => h.stop());
    const { services, clock, hub } = h;
    const person = await services.people.get('Bob');
    const older = await createProject(services, 'older');
    const newer = await createProject(services, 'newer');
    await services.people.update(person.id, {
      permissions: {
        actions: ['ask', 'request'],
        projects: [older.id, newer.id],
      },
    });
    const recipient = await services.people.get(person.id, { idOnly: true });
    const owner = `person:${person.id}`;
    const deps = {
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    };
    await services.kv.set('notification-delivery', owner, {
      action: 'delivery',
      channels: ['web'],
      kinds: [],
      start: 0,
      end: 0,
      byChannel: { web: { kinds: ['activity'], intervalMinutes: 1440 } },
    });
    /**
     * Finish a job through the queue.
     * @param {string} project - Project id
     * @param {string} title - Completion title
     */
    const complete = async (project, title) => {
      await services.queue.enqueue(
        { project, title, prompt: 'work' },
        { by: 'test' }
      );
      const lease = await services.queue.lease({ nodeId: 'n' });
      assert.ok(lease?.leaseToken);
      await services.queue.complete(lease.id, lease.leaseToken);
    };

    const midnight = new Date(clock.now());
    midnight.setHours(24, 0, 0, 0);
    const sameDay = change === 'still unread on the same day';
    const offset = sameDay ? 60 : -20;
    clock.advance(midnight.getTime() - clock.now() + offset * MINUTE_MS);
    await complete(older.id, 'First completed job');
    await deliverInbox(deps);
    const { items } = await inboxOf(services, recipient, clock.now());
    const first = items.find(row => row.title === 'First completed job');
    assert.ok(first);
    clock.advance(60 * MINUTE_MS);
    for (let i = 0; i < 50; i += 1) {
      await complete(newer.id, `New completion ${i}`);
    }
    await deliverInbox(deps);

    if (change === 'project access revoked') {
      await services.people.update(person.id, {
        permissions: { actions: ['ask', 'request'], projects: [newer.id] },
      });
    } else if (change === 'read' || change === 'dismiss') {
      await notifications(
        services,
        {
          person: recipient,
          projectIds: [older.id, newer.id],
          owner,
          admin: false,
        },
        clock.now(),
        {
          cursor: 0,
          limit: 500,
          change: { action: change, key: first.key },
        }
      );
    }
    const early = await services.webChat.list(person.id);
    assert.deepEqual(early, []);
    clock.advance(1380 * MINUTE_MS);
    await deliverInbox(deps);
    const messages = await services.webChat.list(person.id);
    const delivered = change.startsWith('still unread');
    assert.equal(messages.length, delivered ? 1 : 0);
    if (delivered) {
      assert.match(messages[0].text, /First completed job/);
    }
  });
}

for (const first of [PHONES.alice, ALICE_LID, BOB_LID]) {
  it(`routes WhatsApp proof for a mapped phone with first identity ${first}`, async t => {
    const h = await createHarness({ channels: bots });
    t.after(() => h.stop());
    const { services, clock, hub } = h;
    const person = await services.people.update('Alice', {
      identities: { whatsapp: [...new Set([first, PHONES.alice])] },
    });
    await linkChat(h, person.id, 'wa', {
      from: PHONES.alice,
      chatId: ALICE_LID.replace('@', ':7@'),
      lid: ALICE_LID,
    });
    h.sent('wa').length = 0;
    const status = await deliveryStatus(services, person.id, undefined, hub);
    const test = {
      channel: /** @type {const} */ ('whatsapp'),
      now: clock.now(),
    };
    const confirmed = first !== BOB_LID;
    assert.equal(status.connected.includes('whatsapp'), confirmed);
    assert.equal(status.unconfirmedChats.includes('whatsapp'), !confirmed);
    if (confirmed) {
      await deliveryStatus(services, person.id, test, hub);
    } else {
      await assert.rejects(
        deliveryStatus(services, person.id, test, hub),
        /Connect this channel/
      );
    }
    await hub.drainOutbox();
    await services.kv.set('notification-delivery', `person:${person.id}`, {
      action: 'delivery',
      channels: ['whatsapp'],
      kinds: ['alert'],
      start: 0,
      end: 0,
    });
    await hookError(services, 'Private digest alert');
    await deliverInbox({
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    });
    const dms = h.sent('wa').filter(item => item.type === 'dm');
    assert.deepEqual(
      dms.map(item => item.to),
      confirmed ? [ALICE_LID, ALICE_LID] : []
    );
    if (confirmed) {
      assert.match(dms[0].text, /Test notification/);
      assert.match(dms[1].text, /Private digest alert/);
    }
    if (first === ALICE_LID) {
      await deliveryStatus(services, person.id, test, hub);
      await services.people.unlink(person.id, 'whatsapp', ALICE_LID);
      await services.people.update(person.id, {
        identities: { whatsapp: [ALICE_LID, PHONES.alice] },
      });
      await hub.drainOutbox();
      assert.equal(h.sent('wa').filter(item => item.type === 'dm').length, 2);
      const restored = await deliveryStatus(
        services,
        person.id,
        undefined,
        hub
      );
      assert.ok(restored.unconfirmedChats.includes('whatsapp'));
    }
  });
}
