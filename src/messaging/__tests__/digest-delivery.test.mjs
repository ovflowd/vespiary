import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { inboxOf } from '#services/notifications.mjs';
import { createProject } from '#test/services.mjs';

import { deliverInbox, unconfirmedChats } from '../notification-delivery.mjs';
import { cleanupHarness, dms, pausedAdapter } from './delivery-helpers.mjs';
import { createHarness } from './fixtures/harness.mjs';
import { linkChat } from './fixtures/link-chat.mjs';

/** @import { Job } from '../../services/models.d.ts' */
/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness | null} */
let h = null;

cleanupHarness(
  () => h,
  () => {
    h = null;
  }
);

/**
 * Creates a parked job included in private delivery digests.
 *
 * @param {Harness['services']} services - Test services
 * @returns {Promise<Job>}
 */
const createParkedPrivateJob = async services => {
  const project = await createProject(services, 'private');
  const actor = { by: 'test' };
  const job = await services.queue.enqueue(
    { project: project.id, title: 'Private build', prompt: 'work' },
    actor
  );
  await services.queue.park(job.id, actor);

  return job;
};

/**
 * Builds the dependencies for one digest pass.
 *
 * @param {Harness} harness - The active harness
 * @returns {Parameters<typeof deliverInbox>[0]} Digest dependencies
 */
const digestContext = ({ services, clock, hub }) => ({
  services,
  clock,
  hub,
  log: createLogger({ level: 'silent' }),
});

for (const change of [
  'none',
  'opt out',
  'unlink',
  'restrict projects',
  'unverified',
  'group',
]) {
  it(`rechecks private digest destinations and scope: ${change}`, async () => {
    h = await createHarness({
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
    const { services } = h;
    const person = await services.people.get('Bob');
    const owner = `person:${person.id}`;
    const telegram = change === 'group' ? '-100123' : '456';
    for (const [channel, from, chatId] of /** @type {const} */ ([
      ['tg', telegram, telegram],
      ['dc', '789', '123'],
    ])) {
      if (change === 'unverified' && channel === 'tg') {
        await services.people.link(person.id, 'telegram', from);
        continue;
      }
      await linkChat(h, person.id, channel, { from, chatId });
      h.sent(channel).length = 0;
    }
    const pending = await unconfirmedChats(services, person.id);
    assert.deepEqual(
      pending,
      ['unverified', 'group'].includes(change) ? ['telegram'] : []
    );
    await createProject(services, 'restricted');
    const job = await services.queue.enqueue(
      { project: 'restricted', title: 'private', prompt: 'work' },
      { by: 'test' }
    );
    await services.approvals.create({
      jobId: job.id,
      kind: 'shell',
      summary: 'private',
      requestedBy: 'test',
      timeoutSec: 60,
    });
    const prefs = {
      action: 'delivery',
      kinds: ['approval'],
      channels: ['telegram', 'discord'],
      start: 0,
      end: 0,
    };
    await services.kv.set('notification-delivery', owner, prefs);
    const platform = h.platform('tg');
    const send = platform.sendDm.bind(platform);
    platform.sendDm = async message => {
      const result = await send(message);
      if (change === 'opt out') {
        await services.kv.set('notification-delivery', owner, {
          ...prefs,
          channels: [],
        });
      }
      if (change === 'unlink') {
        await services.people.unlink(person.id, 'discord', '789');
        await services.people.link(person.id, 'discord', '789');
      }
      if (change === 'restrict projects') {
        await services.people.update(person.id, {
          permissions: { actions: ['approve'], projects: [] },
        });
      }
      return result;
    };
    await deliverInbox(digestContext(h));
    const refused = change === 'group' || change === 'unverified';
    assert.deepEqual(
      dms(h, 'tg').map(m => m.to),
      refused ? [] : ['456']
    );
    assert.deepEqual(
      dms(h, 'dc').map(m => m.to),
      refused || change === 'none' ? ['789'] : []
    );
  });
}

for (const change of [
  'none',
  'revoke project',
  'unlink',
  'opt out',
  'disable channel',
  'lose leadership',
  'revoke after preference read',
  'unlink after preference read',
  'opt out after preference read',
]) {
  it(`revalidates a prepared Telegram digest before sending: ${change}`, async () => {
    h = await createHarness({
      channels: [
        {
          id: 'tg',
          platform: 'telegram',
          secrets: { botToken: '123:abc' },
        },
      ],
    });
    const { services } = h;
    const person = await services.people.get('Bob');
    await linkChat(h, person.id, 'tg', { from: '456', chatId: '456' });
    h.sent('tg').length = 0;
    const job = await createParkedPrivateJob(services);
    const owner = `person:${person.id}`;
    const prefs = {
      action: 'delivery',
      kinds: ['job'],
      channels: ['telegram'],
      start: 0,
      end: 0,
    };
    await services.kv.set('notification-delivery', owner, prefs);
    const notices = services.jobs.notices;
    const settingsGet = services.settings.get;
    const kvGet = services.kv.get;
    const outsideDelivery = AsyncLocalStorage.snapshot();
    const atSend = change.endsWith('after preference read');
    /** @type {Promise<void> | undefined} */
    let updated;
    let committed = false;
    /** @type {boolean[]} */
    const commitsAtSend = [];
    const platform = h.platform('tg');
    const send = platform.sendDm.bind(platform);
    platform.sendDm = message =>
      send({
        ...message,
        dispatch: start =>
          message.dispatch
            ? message.dispatch(() => {
                commitsAtSend.push(committed);
                return start();
              })
            : start(),
      });
    let prepared = false;
    services.jobs.notices = async (...args) => {
      const rows = await notices(...args);
      prepared ||= rows.some(row => row.id === job.id);
      if (change === 'lose leadership' && prepared) {
        h?.setLeader(false);
      }
      return rows;
    };
    services.settings.get = async (...args) => {
      const value = await settingsGet(...args);
      if (args[0] === 'messaging' && prepared && !atSend) {
        prepared = false;
        if (change === 'revoke project') {
          await services.people.update(person.id, {
            permissions: { actions: ['ask'], projects: [] },
          });
        } else if (change === 'unlink') {
          await services.people.unlink(person.id, 'telegram', '456');
        } else if (change === 'opt out') {
          await services.kv.set('notification-delivery', owner, {
            ...prefs,
            channels: [],
          });
        } else if (change === 'disable channel') {
          const settings = await settingsGet('messaging');
          await services.settings.update('messaging', {
            channels: settings.channels.map(bot => ({
              ...bot,
              enabled: false,
            })),
          });
          return settingsGet(...args);
        } else if (change === 'lose leadership') {
          h?.setLeader(false);
        }
      }
      return value;
    };
    const { store } = h;
    services.kv.get = async (...args) => {
      const value = await kvGet(...args);
      if (
        atSend &&
        prepared &&
        !updated &&
        args[0] === 'notification-delivery' &&
        args[1] === owner
      ) {
        updated = outsideDelivery(async () => {
          if (change.startsWith('revoke')) {
            await services.people.update(person.id, {
              permissions: { actions: ['ask'], projects: [] },
            });
          } else if (change.startsWith('unlink')) {
            await services.people.unlink(person.id, 'telegram', '456');
          } else {
            await services.kv.set('notification-delivery', owner, {
              ...prefs,
              channels: [],
            });
          }
          committed = true;
        });
        if (!store.inTx()) {
          await updated;
        }
      }
      return value;
    };
    await deliverInbox(digestContext(h));
    await updated;
    assert.ok(
      !commitsAtSend.includes(true),
      'delivery started after access changed'
    );
    const sent = await services.digestHistory.read(`${owner}:telegram`);
    if (atSend) {
      assert.equal(committed, true);
    }
    if (change === 'none' || (atSend && commitsAtSend.length)) {
      assert.equal(dms(h, 'tg').length, 1);
      assert.match(dms(h, 'tg')[0].text, /Private build/);
      assert.equal(sent?.length, 1);
    } else {
      assert.deepEqual(dms(h, 'tg'), []);
      assert.deepEqual(sent, []);
    }
  });
}

for (const boundary of /** @type {const} */ ([
  'Discord user lookup',
  'Discord DM lookup',
  'Discord HTTP retry',
  'Telegram HTML rejection',
])) {
  const channel = boundary.startsWith('Discord') ? 'discord' : 'telegram';
  for (const change of ['none', 'revoke project', 'unlink', 'opt out']) {
    it(`authorizes digest dispatch after ${boundary}: ${change}`, async () => {
      h = await createHarness({
        channels: [
          { id: 'digest', platform: channel, secrets: { botToken: '123:abc' } },
        ],
      });
      const { services, hub } = h;
      const person = await services.people.get('Bob');
      await linkChat(h, person.id, 'digest', { from: '456', chatId: '456' });
      await createParkedPrivateJob(services);
      const owner = `person:${person.id}`;
      const prefs = {
        action: 'delivery',
        kinds: ['job'],
        channels: [channel],
        start: 0,
        end: 0,
      };
      await services.kv.set('notification-delivery', owner, prefs);
      const runtime = hub.runtime('digest');
      assert.ok(runtime?.platform);
      const memory = runtime.platform;
      /** @type {string[]} */
      const sent = [];
      let paused = false;
      const adapter = pausedAdapter(
        boundary,
        async () => {
          paused = true;
          if (change === 'revoke project') {
            await services.people.update(person.id, {
              permissions: { actions: ['ask', 'request'], projects: [] },
            });
          } else if (change === 'unlink') {
            await services.people.unlink(person.id, channel, '456');
          } else if (change === 'opt out') {
            await services.kv.set('notification-delivery', owner, {
              ...prefs,
              channels: [],
            });
          }
        },
        sent
      );
      await adapter.start();
      runtime.platform = adapter;
      try {
        await deliverInbox(digestContext(h));
      } finally {
        runtime.platform = memory;
        await adapter.stop();
      }
      assert.equal(paused, true);
      const delivered = await services.digestHistory.read(
        `${owner}:${channel}`
      );
      if (change === 'none') {
        assert.equal(sent.length, 1);
        assert.match(sent[0], /Private build/);
        assert.equal(delivered?.length, 1);
      } else {
        assert.deepEqual(sent, []);
        assert.deepEqual(delivered, []);
      }
    });
  }
}

it('bounds large digest batches and continues after one recipient fails', async t => {
  h = await createHarness({
    people: false,
    messaging: {
      notifications: { defaults: { errors: 'immediate' } },
      web: { enabled: true },
    },
  });
  const { services, hub } = h;
  const first = await services.people.create({
    name: 'First',
    roles: ['owner'],
  });
  const second = await services.people.create({
    name: 'Second',
    roles: ['owner'],
  });
  await services.eventsLog.append('alert', {
    data: {
      level: 'warning',
      kind: 'orchestrator.usage_limited',
      text: `Large usage notice ${'x'.repeat(6500)}`,
    },
  });
  await services.requests.post({
    fromLabel: 'tester',
    source: 'cli',
    text: 'Can I have the API key?',
  });
  for (const [person, kind] of /** @type {const} */ ([
    [first, 'usage'],
    [second, 'request'],
  ])) {
    await services.kv.set('notification-delivery', `person:${person.id}`, {
      action: 'delivery',
      kinds: [kind],
      channels: ['web'],
      start: 0,
      end: 0,
    });
  }
  const runtime = hub.runtimes().find(r => String(r.config.platform) === 'web');
  assert.ok(runtime?.platform);
  const original = services.digestHistory.remember;
  let failed = false;
  /** @type {typeof original} */
  const failOnce = (key, keys) => {
    if (key === `person:${first.id}:web` && !failed) {
      failed = true;
      throw new Error('test digest marker write failure');
    }
    return original(key, keys);
  };
  t.mock.method(services.digestHistory, 'remember', failOnce);
  const observed = t.mock.method(runtime.platform, 'sendDm');
  await deliverInbox(digestContext(h));
  assert.equal(failed, true);
  assert.equal(observed.mock.callCount(), 2);
  assert.ok(
    observed.mock.calls.every(
      ({ arguments: [message] }) => message.text.length <= 6000
    )
  );
  const later = await services.webChat.list(second.id);
  assert.equal(later.length, 1);
  assert.match(later[0].text, /Can I have the API key\?/);
});

for (const channel of ['web', 'telegram']) {
  it(`delivers only the critical failure from a mixed-severity series on ${channel}`, async () => {
    const harness = await createHarness({
      channels: [
        { id: 'tg', platform: 'telegram', secrets: { botToken: '123:abc' } },
      ],
      messaging: { web: { enabled: true } },
    });
    h = harness;
    const { services, clock, store } = harness;
    const person = await services.people.get('Alice');
    if (channel === 'telegram') {
      await linkChat(harness, person.id, 'tg', { from: '456', chatId: '456' });
      harness.sent('tg').length = 0;
    }
    const project = await createProject(services, 'build');
    const actor = { by: 'test' };
    const job = await services.queue.enqueue(
      { project: project.id, title: 'Build', prompt: 'work', maxAttempts: 1 },
      actor
    );
    const lease = await services.queue.lease({ nodeId: 'node' });
    assert.ok(lease?.leaseToken);
    await services.queue.fail(job.id, lease.leaseToken, {
      error: 'Original critical failure',
      retryable: false,
    });
    clock.advance(60_000);
    const rerun = await services.queue.rerun(job.id, actor);
    await store.run(
      "UPDATE jobs SET state='parked', error=?, updated_at=? WHERE id=?",
      ['Later parked warning', clock.now(), rerun.id]
    );
    const owner = `person:${person.id}`;
    const prefs = {
      action: 'delivery',
      kinds: ['job'],
      channels: [channel],
      start: 0,
      end: 0,
    };
    await services.kv.set('notification-delivery', owner, {
      ...prefs,
      onlyCritical: ['job'],
    });
    /** @returns {Promise<{text:string}[]>} Messages on the subscribed channel. */
    const delivered = async () =>
      channel === 'web' ? services.webChat.list(person.id) : dms(harness, 'tg');

    await deliverInbox(digestContext(harness));
    const messages = await delivered();
    assert.equal(messages.length, 1);
    assert.match(
      messages[0].text,
      /critical · Build · Original critical failure/
    );
    const first = await services.digestHistory.read(`${owner}:${channel}`);
    assert.equal(first?.length, 1);

    // The warning can still be delivered if the subscriber enables it.
    await services.kv.set('notification-delivery', owner, prefs);
    await deliverInbox(digestContext(harness));
    const next = await delivered();
    assert.equal(next.length, 2);
    assert.equal(
      next.filter(({ text }) =>
        /warning · Build · Later parked warning/.test(text)
      ).length,
      1
    );
    assert.equal(
      next.filter(({ text }) =>
        /critical · Build · Original critical failure/.test(text)
      ).length,
      1
    );
  });
}

for (const [scenario, expected] of /** @type {const} */ ([
  ['unchanged legacy group', 0],
  ['newer occurrence after legacy acknowledgement', 1],
  ['exact occurrence marker', 1],
])) {
  it(`reconciles Telegram digest history: ${scenario}`, async t => {
    h = await createHarness({
      channels: [
        { id: 'tg', platform: 'telegram', secrets: { botToken: '123:abc' } },
      ],
    });
    const { services, clock, store } = h;
    const person = await services.people.get('Alice');
    await linkChat(h, person.id, 'tg', { from: '456', chatId: '456' });
    h.sent('tg').length = 0;
    const owner = `person:${person.id}`;
    const subscription = `${owner}:telegram`;
    await services.kv.set('notification-delivery', owner, {
      action: 'delivery',
      kinds: ['alert'],
      channels: ['telegram'],
      start: 0,
      end: 0,
    });
    const alert = () =>
      services.eventsLog.append('alert', {
        data: { level: 'error', kind: 'test.error', text: 'Repeated alert' },
      });
    await alert();
    clock.advance(1);
    await alert();
    const inbox = await inboxOf(services, person, clock.now());
    const group = inbox.items.find(item => item.kind === 'alert');
    assert.equal(group?.occurrences, 2);
    const older = group.history?.[0]?.key;
    assert.ok(older);
    const exact = scenario === 'exact occurrence marker';
    if (exact) {
      await services.digestHistory.remember(subscription, [group.key]);
    } else {
      await services.kv.set('notification-sent', subscription, [group.key]);
    }

    clock.advance(600000);
    const writes = [[older]];
    if (scenario === 'newer occurrence after legacy acknowledgement') {
      await alert();
      const current = await inboxOf(services, person, clock.now());
      const newest = current.items.find(item => item.kind === 'alert');
      assert.equal(newest?.occurrences, 3);
      writes.push([newest.key]);
    }
    const remember = t.mock.method(services.digestHistory, 'remember');
    await deliverInbox(digestContext(h));
    assert.equal(dms(h, 'tg').length, expected);
    assert.deepEqual(
      remember.mock.calls.map(({ arguments: [, keys] }) => [...keys]),
      writes
    );
    const markers = await store.all(
      'SELECT occurrence FROM notification_delivery_markers WHERE scope = ?',
      [subscription]
    );
    assert.deepEqual(
      new Set(markers.map(row => row.occurrence)),
      new Set([...writes.flat(), ...(exact ? [group.key] : [])])
    );
    const saved = await services.kv.get('notification-sent', subscription);
    assert.deepEqual(saved, exact ? undefined : [group.key]);
    clock.advance(600000);
    await deliverInbox(digestContext(h));
    assert.equal(dms(h, 'tg').length, expected);
  });
}

for (const total of [1000, 1001]) {
  it(`does not resend a digest with ${total} open unread requests`, async () => {
    h = await createHarness({
      channels: [
        { id: 'tg', platform: 'telegram', secrets: { botToken: '123:abc' } },
      ],
    });
    const { services, clock } = h;
    const person = await services.people.get('Alice');
    await linkChat(h, person.id, 'tg', { from: '456', chatId: '456' });
    h.sent('tg').length = 0;
    const owner = `person:${person.id}`;
    const subscription = `${owner}:telegram`;
    await services.kv.set('notification-delivery', owner, {
      action: 'delivery',
      kinds: ['request'],
      channels: ['telegram'],
      start: 0,
      end: 0,
    });
    for (let i = 0; i < total; i += 1) {
      await services.requests.post({
        fromLabel: 'tester',
        source: 'cli',
        text: `Can I have the API key for service ${i}?`,
      });
      clock.advance(1);
    }
    // Start from the history an existing installation would have saved.
    const { items } = await inboxOf(services, person, clock.now(), {
      limit: Infinity,
    });
    const requests = items.filter(row => row.kind === 'request' && !row.read);
    assert.equal(requests.length, total);
    await services.kv.set(
      'notification-sent',
      subscription,
      requests
        .slice(1)
        .toReversed()
        .map(({ key }) => key)
    );

    await deliverInbox(digestContext(h));
    assert.equal(dms(h, 'tg').length, 1);
    assert.ok(dms(h, 'tg')[0].text.includes(requests[0].title));
    await deliverInbox(digestContext(h));
    assert.equal(dms(h, 'tg').length, 1);
    const sent = await services.digestHistory.read(subscription);
    assert.equal(sent?.length, total);
  });
}
