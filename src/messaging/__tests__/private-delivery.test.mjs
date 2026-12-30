import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';

import * as Discord from 'discord.js';
import { Bot as GrammyBot } from 'grammy';

import { unavailable } from '#core/errors.mjs';
import { createProject } from '#test/services.mjs';

import { OUTBOX_NAMESPACE } from '../constants.mjs';
import { enqueueNotification } from '../outbox.mjs';
import { platformOptions } from '../platforms/__tests__/fixtures/fakes.mjs';
import { createPlatform as discordPlatform } from '../platforms/discord.mjs';
import { createPlatform as telegramPlatform } from '../platforms/telegram.mjs';
import {
  cleanupHarness,
  Events,
  dms,
  notify,
  pausedAdapter,
  pausedSlack,
  settlesBeforeTimeout,
} from './delivery-helpers.mjs';
import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';

/** @import { PollingOptions } from 'grammy' */
/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness | null} */
let h = null;

cleanupHarness(
  () => h,
  () => {
    h = null;
  }
);

describe('private delivery', () => {
  it('pins a person named owner across a rename and alias reuse', async () => {
    h = await createHarness();
    const original = await h.services.people.create({ name: 'owner' });
    await enqueueNotification(
      h.services,
      { text: 'private', dm: true, to: ['owner'] },
      { now: h.clock.now() }
    );
    await h.services.people.update(original.id, { name: 'Else' });
    const other = await h.services.people.create({ name: 'owner' });
    await h.hub.drainOutbox();
    const threadBefore = await h.services.webChat.list(original.id);
    assert.equal(threadBefore[0]?.text, 'private');
    const otherThread = await h.services.webChat.list(other.id);
    assert.deepEqual(otherThread, []);
    assert.deepEqual(dms(h), []);
  });
  it('scrubs synthetic credentials before storage and limits announcement fields', async () => {
    h = await createHarness();
    const marker = 'ghp_SYNTHETIC123456789';
    const { id } = await enqueueNotification(
      h.services,
      { text: marker, to: ['Alice'], dm: true },
      { now: h.clock.now() }
    );
    const stored = await h.services.kv.get(OUTBOX_NAMESPACE, id);
    assert.ok(!JSON.stringify(stored).includes(marker));
    const approval = await h.services.approvals.create({
      requestedBy: 'bot',
      kind: 'command',
      summary: marker,
      detail: { reason: marker, extra: 'privateField' },
    });
    assert.ok(!JSON.stringify(approval).includes(marker));
    await h.settle();
    assert.doesNotMatch(JSON.stringify(h.sent('wa')), /SYNTHETIC|privateField/);
  });
  it('budgets explicit web DMs, exempts alerts and retries once', async () => {
    h = await createHarness({
      messaging: {
        notifications: { defaults: { errors: 'immediate' } },
        rateLimit: { perHour: 1 },
      },
    });
    const person = await h.services.people.create({ name: 'WebOnly' });
    for (const text of ['one', 'two', 'alert']) {
      await notify(h, {
        text,
        kind: text === 'alert' ? 'alert' : 'info',
        dm: true,
        to: ['WebOnly'],
      });
    }
    const thread = () => h?.services.webChat.list(person.id);
    const initial = await thread();
    assert.equal(initial?.length, 2);
    h.clock.advance(3600001);
    await h.hub.drainOutbox();
    const later = await thread();
    assert.equal(later?.at(-1)?.text, 'two');
  });
  it('refuses chat decisions by the requester even after renaming', async () => {
    h = await createHarness();
    const person = await h.services.people.get('Alice');
    const approval = await h.services.approvals.create({
      kind: 'test',
      requestedBy: 'old label',
      requesterId: person.id,
      summary: 'self',
    });
    await h.settle();
    for (const answer of ['yes', 'no']) {
      await h.receive({
        from: PHONES.alice,
        text: `${answer} ${approval.ref}`,
      });
      const pending = await h.services.approvals.get(approval.id);
      assert.equal(pending.state, 'pending');
    }
  });
});

for (const interruption of ['shutdown', 'leadership loss']) {
  it(`retries an interrupted outbox delivery after ${interruption}`, async () => {
    h = await createHarness({
      messaging: {
        notifications: { defaults: { errors: 'immediate' } },
        web: { enabled: false },
      },
      channels: [
        { id: 'wa', platform: 'whatsapp', group: GROUP },
        { id: 'dc', platform: 'discord', secrets: { botToken: 'test' } },
      ],
    });
    const { services, clock, hub, setLeader } = h;
    const early = h.sent();
    const alice = await services.people.get('Alice');
    const carol = await services.people.update('Carol', {
      identities: { discord: ['456'] },
    });
    await enqueueNotification(
      services,
      { kind: 'alert', text: 'Build failed', to: ['Alice', 'Carol'], dm: true },
      { now: clock.now() }
    );
    const [key] = await services.kv.keys(OUTBOX_NAMESPACE);
    assert.ok(key);

    /** @type {string[]} */
    const sent = [];
    /** @type {Promise<void> | undefined} */
    let stopping;
    const adapter = pausedAdapter(
      'Discord DM lookup',
      async () => {
        if (interruption === 'shutdown') {
          stopping = hub.stop();
        } else {
          setLeader(false);
        }
      },
      sent
    );
    const runtime = hub.runtime('dc');
    assert.ok(runtime?.platform);
    const memory = runtime.platform;
    await adapter.start();
    runtime.platform = adapter;
    await hub.drainOutbox();
    await stopping;
    if (interruption === 'leadership loss') {
      runtime.platform = memory;
      await adapter.stop();
    }

    assert.deepEqual(sent, []);
    assert.equal(early.filter(m => m.type === 'dm').length, 1);
    const pending = await services.kv.get(OUTBOX_NAMESPACE, key);
    assert.ok(pending, 'interrupted delivery is still queued');
    assert.deepEqual(pending.done, [`dm:${alice.id}`]);
    clock.advance(61_000);
    if (interruption === 'shutdown') {
      await hub.start();
    } else {
      setLeader(true);
    }
    await hub.drainOutbox();
    const ownerDeliveries = new Set([...early, ...h.sent()]);
    assert.equal([...ownerDeliveries].filter(m => m.type === 'dm').length, 1);
    assert.deepEqual(
      dms(h, 'dc').map(m => m.to),
      [carol.identities.discord?.[0]]
    );
    const remaining = await services.kv.keys(OUTBOX_NAMESPACE);
    assert.deepEqual(remaining, []);
  });
}

for (const [platform, path] of /** @type {const} */ ([
  ['discord', '/users/1300000000000000001'],
  ['discord', '/users/@me/channels'],
  ['discord', '/channels/1100000000000000001/messages'],
  ['telegram', '/bot123:abc/sendMessage'],
])) {
  it(
    `persists outbox progress on shutdown during ${platform} ${path}`,
    { timeout: 5000 },
    async test => {
      const to = platform === 'discord' ? '1300000000000000001' : '456';
      const channelId = '1100000000000000001';
      const telegramAccount = {
        id: 1,
        is_bot: true,
        username: 'test',
        first_name: 'Test',
      };
      const requested = Promise.withResolvers();
      let attempts = 0;
      /**
       * Simulates the HTTP server with a finite stall so a regression can settle.
       * @param {string | URL} url - HTTP endpoint
       * @param {{signal?: AbortSignal | null}} [init] - HTTP options
       * @returns {Promise<Response>}
       */
      const respond = async (url, init) => {
        const endpoint = new URL(url).pathname.replace(/^\/api\/v10/, '');
        if (endpoint === path && ++attempts === 1) {
          requested.resolve(init?.signal);
          if (platform === 'discord') {
            return Response.json(
              { retry_after: 2 },
              {
                status: 429,
                headers: { 'Retry-After': '2' },
              }
            );
          }
          await setTimeout(2000, undefined, {
            signal: init?.signal ?? undefined,
          });
        }
        if (endpoint === '/users/@me/channels') {
          return Response.json({
            id: channelId,
            type: Discord.ChannelType.DM,
            recipients: [{ id: to, username: 'carol' }],
          });
        }
        if (endpoint.endsWith('/messages')) {
          return Response.json({
            id: '1',
            channel_id: channelId,
            author: { id: '1', username: 'bot' },
          });
        }
        if (endpoint === '/bot123:abc/getMe') {
          return Response.json({ ok: true, result: telegramAccount });
        }
        if (endpoint === '/bot123:abc/sendMessage') {
          return Response.json({ ok: true, result: { message_id: 1 } });
        }
        assert.equal(endpoint, `/users/${to}`);
        return Response.json({ id: to, username: 'carol' });
      };
      class Client extends Discord.Client {
        async login() {
          this.rest.setToken('test');
          this.user = /** @type {Discord.ClientUser} */ ({
            id: '1200000000000000001',
            username: 'bot',
          });
          this.emit(
            Events.ClientReady,
            /** @type {Discord.Client<true>} */ (this)
          );
          return 'test';
        }
      }
      class TelegramBot extends GrammyBot {
        constructor() {
          super('123:abc', { client: { fetch: respond } });
        }
        /** @param {PollingOptions} [options] - Polling options */
        async start(options) {
          await options?.onStart?.(this.botInfo);
        }
      }
      h = await createHarness({
        messaging: {
          notifications: { defaults: { errors: 'immediate' } },
          web: { enabled: false },
        },
        channels: [
          { id: 'wa', platform: 'whatsapp', group: GROUP },
          { id: 'bot', platform, secrets: { botToken: '123:abc' } },
        ],
      });
      const { services, clock, hub } = h;
      const delivered = h.sent();
      const alice = await services.people.get('Alice');
      await services.people.update('Carol', {
        identities: { [platform]: [to] },
      });
      await enqueueNotification(
        services,
        {
          kind: 'alert',
          text: 'Build failed',
          to: ['Alice', 'Carol'],
          dm: true,
        },
        { now: clock.now() }
      );
      const [key] = await services.kv.keys(OUTBOX_NAMESPACE);
      assert.ok(key);
      const adapter =
        platform === 'discord'
          ? discordPlatform(
              platformOptions(
                { platform },
                {
                  lib: {
                    ...Discord,
                    Client,
                    DefaultRestOptions: {
                      ...Discord.DefaultRestOptions,
                      makeRequest: respond,
                    },
                  },
                }
              )
            )
          : telegramPlatform(
              platformOptions({ platform }, { lib: { Bot: TelegramBot } })
            );
      const runtime = hub.runtime('bot');
      assert.ok(runtime?.platform);
      await adapter.start();
      runtime.platform = adapter;
      if (platform === 'telegram') {
        const timeout = AbortSignal.timeout;
        test.mock.method(AbortSignal, 'timeout', (/** @type {number} */ ms) => {
          assert.ok(ms < 30_000);
          return timeout(100);
        });
      }
      const draining = hub.drainOutbox();
      /** Fails if draining finishes without making the expected request. */
      const missingRequest = async () => {
        await draining;
        assert.fail(`Missing HTTP request for ${path}`);
      };
      const signal = await Promise.race([requested.promise, missingRequest()]);
      await setImmediate();
      const stopped = hub.stop();
      try {
        const completed = await settlesBeforeTimeout(stopped);
        assert.equal(completed, true);
        if (platform === 'telegram') {
          assert.equal(signal?.aborted, true);
        }
        const pending = await services.kv.get(OUTBOX_NAMESPACE, key);
        assert.deepEqual(pending?.done, [`dm:${alice.id}`]);
        assert.equal(attempts, 1);
      } finally {
        await stopped;
        await draining;
      }
      clock.advance(61_000);
      await hub.start();
      await hub.drainOutbox();
      assert.equal(delivered.filter(item => item.type === 'dm').length, 1);
      assert.deepEqual(dms(h), []);
      assert.deepEqual(
        dms(h, 'bot').map(item => item.to),
        [to]
      );
      const remaining = await services.kv.keys(OUTBOX_NAMESPACE);
      assert.deepEqual(remaining, []);
    }
  );
}

for (const [phase, path, status, lane] of /** @type {const} */ ([
  ['pending DM lookup', '/api/conversations.open', null, 'outbox'],
  ['rate-limited DM lookup', '/api/conversations.open', 429, 'outbox'],
  ['rate-limited DM post', '/api/chat.postMessage', 429, 'outbox'],
  ['rate-limited DM lookup', '/api/conversations.open', 429, 'progress'],
])) {
  it(`stops during a Slack ${phase} in the ${lane} lane`, async test => {
    h = await createHarness({
      messaging: { progress: { level: 'normal' }, web: { enabled: false } },
      channels: [
        { id: 'wa', platform: 'whatsapp', group: GROUP },
        {
          id: 'slack',
          platform: 'slack',
          secrets: { botToken: 'test', appToken: 'xapp-fake' },
        },
      ],
    });
    const { services, clock, hub } = h;
    const early = h.sent();
    const alice = await services.people.get('Alice');
    const carol = await services.people.update('Carol', {
      identities: { slack: ['456'] },
    });
    if (lane === 'progress') {
      await services.people.update('Alice', {
        identities: { whatsapp: [], slack: ['123'] },
      });
      await services.eventsLog.append('job.succeeded', {
        data: { jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAB2', title: 'Build' },
      });
      await hub.progress.idle();
    } else {
      await enqueueNotification(
        services,
        {
          kind: 'alert',
          text: 'Build failed',
          to: ['Alice', 'Carol'],
          dm: true,
        },
        { now: clock.now() }
      );
    }
    /** @type {string[]} */
    const sent = [];
    const requested = Promise.withResolvers();
    let attempts = 0;
    const adapter = pausedSlack(test, async () => {}, sent, {
      async respond(url, signal) {
        if (url !== path || attempts++ !== 0) {
          return;
        }
        requested.resolve(signal);
        if (status === null) {
          await setTimeout(2000, undefined, { signal: signal ?? undefined });
          return;
        }
        return new Response(null, { status, headers: { 'Retry-After': '2' } });
      },
    });
    const runtime = hub.runtime('slack');
    assert.ok(runtime?.platform);
    await adapter.start();
    runtime.platform = adapter;
    const draining =
      lane === 'progress' ? hub.progress.flush() : hub.drainOutbox();
    const signal = await requested.promise;
    await setImmediate();
    const stopped = hub.stop();
    try {
      const completed = await settlesBeforeTimeout(stopped);
      assert.equal(completed, true);
      if (status === null) {
        assert.equal(signal?.aborted, true);
      }
      assert.deepEqual(sent, []);
      assert.equal(attempts, 1);
    } finally {
      await stopped;
      await draining;
    }
    if (lane === 'progress') {
      return;
    }
    const [key] = await services.kv.keys(OUTBOX_NAMESPACE);
    assert.ok(key);
    const pending = await services.kv.get(OUTBOX_NAMESPACE, key);
    assert.deepEqual(pending?.done, [`dm:${alice.id}`]);
    clock.advance(61_000);
    await hub.start();
    await hub.drainOutbox();
    assert.equal(early.filter(m => m.type === 'dm').length, 1);
    assert.deepEqual(dms(h), []);
    assert.deepEqual(
      dms(h, 'slack').map(m => m.to),
      [carol.identities.slack?.[0]]
    );
    const remaining = await services.kv.keys(OUTBOX_NAMESPACE);
    assert.deepEqual(remaining, []);
  });
}

it('ends Slack HTTP retries when private delivery is interrupted', async test => {
  /** @type {string[]} */
  const sent = [];
  const adapter = pausedSlack(test, async () => {}, sent, { retries: 2 });
  test.after(() => adapter.stop());
  await adapter.start();
  let dispatches = 0;
  await assert.rejects(
    adapter.sendDm({
      to: '456',
      text: 'Private alert',
      async dispatch(start) {
        dispatches += 1;
        if (dispatches > 1) {
          throw unavailable('Messaging delivery is interrupted');
        }
        return start();
      },
    }),
    { code: 'E_UNAVAILABLE' }
  );
  assert.equal(dispatches, 2);
  assert.deepEqual(sent, []);
});

for (const [platform, boundary, change] of /** @type {const} */ ([
  ['discord', 'Discord DM lookup', 'none'],
  ['discord', 'Discord user lookup', 'revoke project'],
  ['discord', 'Discord DM lookup', 'revoke project'],
  ['discord', 'Discord DM lookup', 'relink'],
  ['discord', 'Discord DM lookup', 'disable DMs'],
  ['discord', 'Discord HTTP retry', 'revoke project'],
  ['telegram', 'Telegram HTML rejection', 'revoke project'],
  ['slack', 'Slack HTTP retry', 'none'],
  ['slack', 'Slack HTTP retry', 'revoke project'],
])) {
  it(`authorizes outbox dispatch after ${boundary}: ${change}`, async test => {
    h = await createHarness({
      messaging: { notifications: { defaults: { errors: 'immediate' } } },
      channels: [
        {
          id: 'chat',
          platform,
          secrets: { botToken: '123:abc', appToken: 'xapp-fake' },
        },
      ],
    });
    const { services, hub } = h;
    const project = await createProject(services, 'private');
    const person = await services.people.update('Carol', {
      permissions: { actions: ['ask', 'request'], projects: [project.id] },
      identities: { [platform]: ['456'] },
    });
    const job = await services.queue.enqueue(
      { project: project.id, title: 'Private build', prompt: 'work' },
      { by: 'test' }
    );
    await services.eventsLog.append('alert', {
      subject: { kind: 'job', id: job.id },
      data: { level: 'error', kind: 'ci.failed', text: 'Private CI failure' },
    });
    await hub.progress.idle();
    const queued = await services.kv.keys(OUTBOX_NAMESPACE);
    assert.equal(queued.length, 1);

    /** @type {string[]} */
    const sent = [];
    let paused = false;
    const pause = async () => {
      paused = true;
      if (change === 'revoke project') {
        await services.people.update(person.id, {
          permissions: { actions: ['ask', 'request'], projects: [] },
        });
      } else if (change === 'relink') {
        await services.people.unlink(person.id, platform, '456');
        await services.people.link(person.id, platform, '789');
      } else if (change === 'disable DMs') {
        const settings = await services.settings.get('messaging');
        await services.settings.update('messaging', {
          channels: settings.channels.map(bot => ({ ...bot, dm: false })),
        });
      }
    };
    const adapter =
      boundary === 'Slack HTTP retry'
        ? pausedSlack(test, pause, sent)
        : pausedAdapter(boundary, pause, sent);
    const runtime = hub.runtime('chat');
    assert.ok(runtime?.platform);
    const memory = runtime.platform;
    await adapter.start();
    runtime.platform = adapter;
    try {
      await hub.drainOutbox();
    } finally {
      runtime.platform = memory;
      await adapter.stop();
    }
    assert.equal(paused, true);
    if (change === 'none') {
      assert.equal(sent.length, 1);
      assert.match(sent[0], /Private CI failure/);
    } else {
      assert.deepEqual(sent, []);
    }
    const pending = await services.kv.keys(OUTBOX_NAMESPACE);
    assert.deepEqual(pending, []);
  });
}
