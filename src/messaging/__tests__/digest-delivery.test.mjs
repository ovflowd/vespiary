import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createProject } from '#test/services.mjs';

import { deliverInbox, unconfirmedChats } from '../notification-delivery.mjs';
import { cleanupHarness, dms, pausedAdapter } from './delivery-helpers.mjs';
import { createHarness } from './fixtures/harness.mjs';

/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness | null} */
let h = null;

cleanupHarness(
  () => h,
  () => {
    h = null;
  }
);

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
    const { services, clock, hub } = h;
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
      const { code } = await services.people.createLinkCode(person.id);
      await h.receive(
        { from, chatKind: 'dm', chatId, text: `/link ${code}` },
        channel
      );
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
    await deliverInbox({
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    });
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
    const { services, clock, hub } = h;
    const person = await services.people.get('Bob');
    const { code } = await services.people.createLinkCode(person.id);
    await h.receive(
      { from: '456', chatKind: 'dm', chatId: '456', text: `/link ${code}` },
      'tg'
    );
    h.sent('tg').length = 0;
    const project = await createProject(services, 'private');
    const actor = { by: 'test' };
    const job = await services.queue.enqueue(
      { project: project.id, title: 'Private build', prompt: 'work' },
      actor
    );
    await services.queue.park(job.id, actor);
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
    await deliverInbox({
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    });
    await updated;
    assert.ok(
      !commitsAtSend.includes(true),
      'delivery started after access changed'
    );
    const sent = await services.kv.get(
      'notification-sent',
      `${owner}:telegram`
    );
    if (atSend) {
      assert.equal(committed, true);
    }
    if (change === 'none' || (atSend && commitsAtSend.length)) {
      assert.equal(dms(h, 'tg').length, 1);
      assert.match(dms(h, 'tg')[0].text, /Private build/);
      assert.equal(sent?.length, 1);
    } else {
      assert.deepEqual(dms(h, 'tg'), []);
      assert.equal(sent, undefined);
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
      const { services, clock, hub } = h;
      const person = await services.people.get('Bob');
      const { code } = await services.people.createLinkCode(person.id);
      await h.receive(
        { from: '456', chatKind: 'dm', chatId: '456', text: `/link ${code}` },
        'digest'
      );
      const project = await createProject(services, 'private');
      const actor = { by: 'test' };
      const job = await services.queue.enqueue(
        { project: project.id, title: 'Private build', prompt: 'work' },
        actor
      );
      await services.queue.park(job.id, actor);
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
        await deliverInbox({
          services,
          clock,
          hub,
          log: createLogger({ level: 'silent' }),
        });
      } finally {
        runtime.platform = memory;
        await adapter.stop();
      }
      assert.equal(paused, true);
      const delivered = await services.kv.get(
        'notification-sent',
        `${owner}:${channel}`
      );
      if (change === 'none') {
        assert.equal(sent.length, 1);
        assert.match(sent[0], /Private build/);
        assert.equal(delivered?.length, 1);
      } else {
        assert.deepEqual(sent, []);
        assert.equal(delivered, undefined);
      }
    });
  }
}

it('bounds large digest batches and continues after one recipient fails', async t => {
  h = await createHarness({
    people: false,
    messaging: { web: { enabled: true } },
  });
  const { services, clock, hub } = h;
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
  const original = services.kv.set;
  let failed = false;
  /** @type {typeof original} */
  const failOnce = (namespace, key, value, options) => {
    if (
      namespace === 'notification-sent' &&
      key === `person:${first.id}:web` &&
      !failed
    ) {
      failed = true;
      throw new Error('test digest marker write failure');
    }
    return original(namespace, key, value, options);
  };
  t.mock.method(services.kv, 'set', failOnce);
  const observed = t.mock.method(runtime.platform, 'sendDm');
  await deliverInbox({
    services,
    clock,
    hub,
    log: createLogger({ level: 'silent' }),
  });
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
