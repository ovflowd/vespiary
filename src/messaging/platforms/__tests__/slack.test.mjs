import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { bare } from '../../__tests__/delivery-helpers.mjs';
import { createHub } from '../../hub.mjs';
import { createPlatform } from '../slack.mjs';
import {
  EventEmitter,
  memoryKv,
  platformOptions,
  record,
  silentLog,
  tick,
} from './fixtures/fakes.mjs';

/** @import { FetchFunction } from '@slack/web-api' */
/** @import { TestContext } from 'node:test' */

const USERS = new Map([
  ['U1', { is_bot: false, is_admin: true, profile: { display_name: 'Alice' } }],
  ['U3', { is_bot: false, real_name: 'Carol' }],
]);

const CHANNEL = 'C0123456789';
const BOT_USER = 'U0BOT';

/**
 * @param {{ checked?: Promise<void>, startError?: any, openError?: any, openedId?: string }} [options]
 * @returns {{ lib: { App: new (...args: never[]) => object; SocketModeReceiver: new (...args: never[]) => object; }; calls: any[]; app: () => any; }}
 */
function fakeBolt(options = {}) {
  /** @type {any[]} */
  const calls = [];
  /** @type {any} */
  let instance = null;
  class SocketModeReceiver {
    /** @param {any} config */
    constructor(config) {
      this.config = config;
      this.client = new EventEmitter();
    }
  }
  class App {
    /** @param {any} config */
    constructor(config) {
      this.config = config;
      /** @type {Record<string, (args: any) => Promise<void>>} */
      this.handlers = {};
      this.started = false;
      this.stopped = false;
      this.webClientOptions = {
        /** @type {FetchFunction} */
        fetch: async (url, init) => {
          const args = new URLSearchParams(String(init?.body));
          const method = new URL(url).pathname.split('/').at(-1);
          if (method === 'conversations.open') {
            if (options.openError) {
              return Response.json({ ok: false, error: options.openError });
            }
            return Response.json({
              ok: true,
              channel: { id: options.openedId ?? `D_${args.get('users')}` },
            });
          }
          if (method === 'reactions.add') {
            calls.push([method, Object.fromEntries(args)]);
            return Response.json({ ok: true });
          }
          const result = await this.client.apiCall(
            'chat.postMessage',
            Object.fromEntries(
              [...args].map(([key, value]) => [
                key,
                key === 'mrkdwn' || key === 'unfurl_links'
                  ? JSON.parse(value)
                  : value,
              ])
            )
          );
          return Response.json({ ok: true, ...result });
        },
      };
      this.client = {
        auth: {
          test: async () => ({
            user_id: BOT_USER,
            user: 'vespiary',
            team: 'home',
          }),
        },
        /**
         * @param {string} method @param {any} args
         * @returns {Promise<{ channel: any; ts: string; }>}
         */
        apiCall: async (method, args) => {
          calls.push([method, args]);
          return {
            channel: args.channel,
            ts: `17650000${calls.length}.000100`,
          };
        },
        conversations: {
          /**
           * @param {any} args
           * @returns
           * {Promise<{ channels: { id: string;
           *   name: string;
           *   num_members: number;
           *   }[];
           *   response_metadata?: undefined;
           *   } | { channels: { id: string;
           *   name: string;
           *   num_members: number;
           *   }[];
           *   response_metadata: { next_cursor: string;
           *   };
           *   }>}
           */
          list: async args =>
            args.cursor
              ? { channels: [{ id: 'C2', name: 'alpha', num_members: 2 }] }
              : {
                  channels: [{ id: CHANNEL, name: 'team', num_members: 5 }],
                  response_metadata: { next_cursor: 'n' },
                },
          /** Two pages: the second member page comes after the cursor. */
          /**
           * @param {{ cursor?: string }} args
           * @returns
           * {Promise<{ members: string[]; response_metadata?: undefined; } | { members: string[]; response_metadata: { next_cursor: string; }; }>}
           */
          members: async args =>
            args.cursor === 'm2'
              ? { members: ['U3'] }
              : {
                  members: ['U1', BOT_USER, 'U2'],
                  response_metadata: { next_cursor: 'm2' },
                },
        },
        users: {
          /**
           * @param {{ user: string }} args
           * @returns
           * {Promise<{ user: { is_bot: boolean;
           *   is_admin: boolean;
           *   profile: { display_name: string;
           *   };
           *   real_name?: undefined;
           *   } | { is_bot: boolean;
           *   real_name: string;
           *   is_admin?: undefined;
           *   profile?: undefined;
           *   } | { is_bot: true;
           *   name: string;
           *   };
           *   }>}
           */
          info: async ({ user }) => ({
            user: USERS.get(user) ?? { is_bot: true, name: 'other-bot' },
          }),
        },
      };
      instance = this;
    }
    /** @param {string} name @param {any} fn */
    event(name, fn) {
      this.handlers[name] = fn;
    }
    /** @param {any} fn */
    error(fn) {
      this.onError = fn;
    }
    async init() {
      await options.checked;
    }
    async start() {
      if (options.startError) {
        throw options.startError;
      }
      this.started = true;
      this.config.receiver.client.emit('connected');
    }
    async stop() {
      this.stopped = true;
    }
  }
  return { lib: { App, SocketModeReceiver }, calls, app: () => instance };
}

/**
 * Gets the message callback registered with the fake Slack app.
 *
 * @param {ReturnType<typeof fakeBolt>} fake - The fake Bolt implementation
 * @returns {any}
 */
const messageHandler = fake => {
  const handler = fake.app().handlers.message;
  assert.ok(handler);

  return handler;
};

/**
 * @param {any} [lib] the real Bolt when left out
 * @param {ReturnType<typeof memoryKv>} [kv]
 * @returns {ReturnType<typeof createPlatform>}
 */
const createSlack = (lib, kv = memoryKv()) =>
  createPlatform(
    platformOptions(
      { platform: 'slack', group: CHANNEL },
      { secrets: { botToken: 'xoxb-1', appToken: 'xapp-1' }, lib, kv }
    )
  );

/**
 * @param {Parameters<typeof fakeBolt>[0]} [options]
 * @param {ReturnType<typeof memoryKv>} [kv] the channel's store, shared to
 * simulate a restart
 * @returns
 * {Promise<{ fake: ReturnType<typeof fakeBolt>; platform: ReturnType<typeof createPlatform>; seen: ReturnType<typeof record>; kv: ReturnType<typeof memoryKv> }>}
 */
async function setup(options, kv = memoryKv()) {
  const fake = fakeBolt(options);
  const platform = createSlack(fake.lib, kv);
  const seen = record(platform);
  await platform.start();
  return { fake, platform, seen, kv };
}

/**
 * Counts what is downloaded, and answers with a short text.
 *
 * @param {TestContext} t
 * @returns {{ url: string; authorization: string | null; }[]}
 */
function mockDownloads(t) {
  /** @type {{ url: string, authorization: string | null }[]} */
  const requests = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      requests.push({
        url,
        authorization: new Headers(init.headers).get('authorization'),
      });
      return new Response('data');
    }
  );
  return requests;
}

/**
 * Shares one file in a DM and returns it as the platform emits it.
 *
 * @param {Awaited<ReturnType<typeof setup>>} slack
 * @param {Record<string, unknown>} file
 * @returns {Promise<any>}
 */
async function shareFile({ fake, seen }, file) {
  await fake.app().handlers.message({
    event: {
      channel: 'D1',
      channel_type: 'im',
      user: 'U1',
      ts: '5',
      subtype: 'file_share',
      files: [{ name: 'a.txt', mimetype: 'text/plain', ...file }],
    },
  });
  return seen.messages.at(-1).attachments[0];
}

describe('slack platform', () => {
  it('starts in Socket Mode and reports the account', async () => {
    const { fake, platform, seen } = await setup();
    assert.deepEqual(
      seen.statuses.map(({ status, account }) => [status, account]),
      [
        ['connecting', null],
        ['connected', 'vespiary@home'],
      ]
    );
    assert.equal(fake.app().config.token, 'xoxb-1');
    assert.equal(fake.app().config.receiver.config.appToken, 'xapp-1');
    fake.app().config.receiver.client.emit('reconnecting');
    assert.equal(platform.status().status, 'connecting');
    fake.app().config.receiver.client.emit('connected');
    assert.equal(platform.status().status, 'connected');
    await platform.stop();
    assert.equal(fake.app().stopped, true);
  });

  it('reports bad tokens', async () => {
    const { platform } = await setup({
      startError: Object.assign(new Error('x'), {
        data: { error: 'invalid_auth' },
      }),
    });
    assert.deepEqual(
      [
        platform.status().status,
        platform.status().detail,
        platform.status().reason,
      ],
      ['error', 'invalid bot or app token', 'credentials']
    );
  });

  it('survives a bot token that Slack refuses', async t => {
    const fetched = t.mock.method(globalThis, 'fetch', async () =>
      Response.json({ ok: false, error: 'invalid_auth' })
    );
    const platform = createSlack();
    // With the real Bolt, whose own token check once ended the process.
    await platform.start();
    await tick();
    assert.equal(platform.status().status, 'error');
    assert.equal(platform.status().reason, 'credentials');
    assert.deepEqual(
      fetched.mock.calls.map(({ arguments: [url] }) => String(url)),
      ['https://slack.com/api/auth.test']
    );
  });

  it('opens no socket once stopped while the token is checked', async () => {
    const checked = Promise.withResolvers();
    const fake = fakeBolt({ checked: checked.promise });
    const platform = createSlack(fake.lib);
    const starting = platform.start();
    await tick();
    await platform.stop();
    checked.resolve(undefined);
    await starting;
    assert.equal(fake.app().started, false);
    assert.equal(platform.status().status, 'stopped');
  });

  it('gives the text as typed, without escapes and link markup', async () => {
    const { fake, seen } = await setup();
    for (const [text, typed] of [
      ['a &amp;&amp; b &lt; c &gt; d', 'a && b < c > d'],
      [
        `<@${BOT_USER}> see <https://a.example/x?b=1&amp;c=2|a.example/x> and <https://b.example>`,
        'see https://a.example/x?b=1&c=2 and https://b.example',
      ],
      [
        'run <http://build.sh|build.sh> on <https://a.example/?b=1&amp;c=2|a.example/?b=1&amp;c=2>',
        'run build.sh on a.example/?b=1&c=2',
      ],
      ['&lt;https://a.example|x&gt; &amp;lt;', '<https://a.example|x> &lt;'],
      ['ask <@U3> in <#C2|alpha>', 'ask <@U3> in <#C2|alpha>'],
    ]) {
      await fake.app().handlers.message?.({
        event: { channel: CHANNEL, user: 'U1', ts: '6', text },
      });
      assert.equal(seen.messages.at(-1).text, typed);
    }
  });

  it('normalizes person messages and ignores bots, edits and other channels', async () => {
    const { fake, seen } = await setup();
    const handle = messageHandler(fake);
    await handle({
      event: {
        channel: CHANNEL,
        channel_type: 'channel',
        user: 'U1',
        text: `<@${BOT_USER}> yes K7Q2`,
        ts: '1765000000.000200',
        thread_ts: '1765000000.000100',
        files: [
          {
            mimetype: 'audio/webm',
            subtype: 'slack_audio',
            size: 5,
            url_private: 'https://files/x',
          },
        ],
      },
    });
    await handle({
      event: {
        channel: CHANNEL,
        user: 'U1',
        subtype: 'message_changed',
        ts: '1',
      },
    });
    await handle({
      event: { channel: CHANNEL, bot_id: 'B1', user: 'U9', ts: '2' },
    });
    await handle({
      event: { channel: 'C_OTHER', user: 'U1', ts: '3', text: 'x' },
    });
    await handle({
      event: {
        channel: 'D1',
        channel_type: 'im',
        user: 'U1',
        ts: '4',
        text: 'private',
      },
    });
    assert.equal(seen.messages.length, 2);
    const [group, dm] = seen.messages;
    assert.equal(group.text, 'yes K7Q2');
    assert.equal(group.mentionsBot, true);
    assert.equal(group.messageId, `${CHANNEL}:1765000000.000200`);
    assert.equal(group.quoted.messageId, `${CHANNEL}:1765000000.000100`);
    assert.equal(group.attachments[0].kind, 'voice');
    assert.equal(group.at, 1_765_000_000_000);
    assert.equal(dm.chatKind, 'dm');
  });

  for (const [name, file] of Object.entries({
    'its download address': {
      url_private: 'https://files.slack.com/view/a.txt',
      url_private_download: 'https://files.slack.com/a.txt',
    },
    'its only address': { url_private: 'https://files.slack.com/a.txt' },
    'an address in upper case': {
      url_private_download: 'HTTPS://FILES.SLACK.COM/a.txt',
    },
    'a download address on Slack beside another one': {
      url_private: 'https://files.example/a.txt',
      url_private_download: 'https://files.slack.com/a.txt',
    },
  })) {
    it(`downloads a file with the bot token from ${name}`, async t => {
      const slack = await setup();
      const requests = mockDownloads(t);
      const attachment = await shareFile(slack, file);
      const data = await attachment.download(100);
      assert.deepEqual(data, Buffer.from('data'));
      assert.deepEqual(requests, [
        {
          url: 'https://files.slack.com/a.txt',
          authorization: 'Bearer xoxb-1',
        },
      ]);
    });
  }

  for (const [name, file] of Object.entries({
    'another host': { url_private: 'https://files.example/a.txt' },
    'plain http': { url_private: 'http://files.slack.com/a.txt' },
    'a host that starts like Slack': {
      url_private: 'https://files.slack.com.example/a.txt',
    },
    'a host that ends like Slack': {
      url_private: 'https://files.notslack.com/a.txt',
    },
    'another host of Slack': { url_private: 'https://team.slack.com/a.txt' },
    'a subdomain of the file host': {
      url_private: 'https://a.files.slack.com/a.txt',
    },
    'a host behind a user name': {
      url_private: 'https://files.slack.com@files.example/a.txt',
    },
    'a user name': { url_private: 'https://me@files.slack.com/a.txt' },
    'another port': { url_private: 'https://files.slack.com:8443/a.txt' },
    'a download address elsewhere': {
      url_private: 'https://files.slack.com/a.txt',
      url_private_download: 'https://files.example/a.txt',
    },
    'an address on Slack that an app gave it': {
      is_external: true,
      url_private: 'https://files.slack.com/a.txt',
    },
  })) {
    it(`requests nothing for a file with ${name}`, async t => {
      const slack = await setup();
      const requests = mockDownloads(t);
      const attachment = await shareFile(slack, file);
      await assert.rejects(attachment.download(100), {
        code: 'E_INVALID',
        message: 'stored outside Slack; upload the file itself instead',
      });
      assert.deepEqual(requests, []);
    });
  }

  it('requests nothing for a file without an address', async t => {
    const slack = await setup();
    const requests = mockDownloads(t);
    const attachment = await shareFile(slack, {});
    await assert.rejects(attachment.download(100), { code: 'E_UNAVAILABLE' });
    assert.deepEqual(requests, []);
  });

  it('maps thumbs reactions and ignores other emoji', async () => {
    const { fake, seen } = await setup();
    const handle = fake.app().handlers.reaction_added;
    await handle?.({
      event: {
        user: 'U1',
        reaction: '+1::skin-tone-3',
        item: { type: 'message', channel: CHANNEL, ts: '9' },
      },
    });
    await handle?.({
      event: {
        user: 'U1',
        reaction: 'tada',
        item: { type: 'message', channel: CHANNEL, ts: '9' },
      },
    });
    assert.equal(seen.reactions.length, 1);
    assert.equal(seen.reactions[0].emoji, '\u{1F44D}');
    assert.equal(seen.reactions[0].messageId, `${CHANNEL}:9`);
  });

  it('posts in threads with mentions, opens DMs and reacts by name', async () => {
    const { fake, platform } = await setup();
    const sent = await platform.sendGroup({
      text: 'hi',
      mentions: [{ platformId: 'U1', name: 'Alice' }],
      replyTo: `${CHANNEL}:1765000000.000200`,
    });
    const [method, args] = fake.calls[0];
    assert.equal(method, 'chat.postMessage');
    assert.deepEqual(args, {
      channel: CHANNEL,
      text: 'hi\n<@U1>',
      mrkdwn: true,
      unfurl_links: false,
      thread_ts: '1765000000.000200',
    });
    assert.match(sent.messageId, new RegExp(`^${CHANNEL}:`));
    const dm = await platform.sendDm({ to: 'U1', text: 'psst' });
    assert.match(dm.messageId, /^D_U1:/);
    const reacted = await platform.react({
      chatId: CHANNEL,
      messageId: `${CHANNEL}:9`,
      emoji: '\u{1F4E8}',
    });
    assert.equal(reacted, true);
    assert.deepEqual(fake.calls.at(-1), [
      'reactions.add',
      { channel: CHANNEL, timestamp: '9', name: 'incoming_envelope' },
    ]);
  });

  it('refuses a group returned by a private conversation lookup', async () => {
    const { platform, fake } = await setup({ openedId: 'G123' });
    await assert.rejects(platform.sendDm({ to: 'U123', text: 'private' }), {
      code: 'E_FORBIDDEN',
    });
    assert.deepEqual(fake.calls, []);
  });

  it('maps refused DMs to E_FORBIDDEN', async () => {
    const { platform } = await setup({
      openError: 'user_not_found',
    });
    await assert.rejects(platform.sendDm({ to: 'U404', text: 'x' }), {
      code: 'E_FORBIDDEN',
    });
  });

  it('pages through channels and lists human members', async () => {
    const { platform } = await setup();
    const groups = await platform.listGroups();
    assert.deepEqual(
      groups.map(group => group.name),
      ['#alpha', '#team']
    );
    const members = await platform.listMembers();
    assert.deepEqual(members, [
      { platformId: 'U1', displayName: 'Alice', admin: true },
      { platformId: 'U3', displayName: 'Carol', admin: false },
    ]);
  });

  it('looks a user up in the workspace directory', async () => {
    const { platform } = await setup();
    const names = await platform.describeUser('U1');
    assert.equal(names?.displayName, 'Alice');
  });

  it('forwards follow-ups in a thread the bot answered in, also after a restart', async () => {
    const first = await setup();
    await first.platform.sendGroup({
      text: 'forwarded',
      replyTo: `${CHANNEL}:1765000000.000100`,
    });
    await first.platform.stop();
    const { fake, seen } = await setup(undefined, first.kv);
    const handle = messageHandler(fake);
    await handle({
      event: {
        channel: CHANNEL,
        channel_type: 'channel',
        user: 'U1',
        text: 'and one more thing',
        ts: '1765000000.000300',
        thread_ts: '1765000000.000100',
        parent_user_id: 'U1',
      },
    });
    await handle({
      event: {
        channel: CHANNEL,
        channel_type: 'channel',
        user: 'U1',
        text: "under the bot's own post",
        ts: '1765000000.000500',
        thread_ts: '1765000000.000400',
        parent_user_id: BOT_USER,
      },
    });
    assert.deepEqual(
      seen.messages.map(message => message.quoted?.fromBot),
      [true, true]
    );
  });
});

describe('slack channel', () => {
  it('tells the sender why a file stored elsewhere is not taken, and forwards the message', async t => {
    const requests = mockDownloads(t);
    const fake = fakeBolt();
    const { services, events, paths, nodeId, clock, cleanup } =
      await createTestServices();
    await services.people.create({
      name: 'Bob',
      roles: ['approver'],
      identities: { slack: ['U1'] },
    });
    await services.settings.update('messaging', {
      channels: [
        {
          id: 'sl',
          platform: 'slack',
          group: CHANNEL,
          secrets: { botToken: 'xoxb-1', appToken: 'xapp-1' },
        },
      ],
    });
    await services.kv.set('integration.terms', 'slack:sl', {
      version: TERMS.slack.version,
    });
    const hub = createHub(
      {
        config: /** @type {any} */ ({}),
        services,
        events,
        log: silentLog,
        paths,
        nodeId,
        isLeader: () => true,
        leaderEpoch: () => 1,
        verifyLeader: async () => true,
        url: () => null,
        secrets: /** @type {any} */ ({}),
        clock,
      },
      {
        factories: {
          slack: options => createPlatform({ ...options, lib: fake.lib }),
        },
      }
    );
    t.after(async () => {
      await hub.stop();
      await cleanup();
    });
    await hub.start();
    await waitUntil(
      () => hub.runtime('sl')?.platform?.status().status === 'connected'
    );
    await fake.app().handlers.message({
      event: {
        channel: 'D1',
        channel_type: 'im',
        user: 'U1',
        text: 'see this',
        ts: '1765000000.000200',
        subtype: 'file_share',
        files: [
          {
            name: 'plan.txt',
            mimetype: 'text/plain',
            mode: 'external',
            is_external: true,
            url_private: 'https://files.example/plan.txt',
          },
        ],
      },
    });
    await waitUntil(async () => {
      const open = await services.requests.countOpen();
      return open === 1;
    });
    const [request] = await services.requests.listOpen();
    assert.equal(
      request?.text,
      '[attachment refused: stored outside Slack; upload the file itself instead] see this'
    );
    assert.deepEqual(
      fake.calls
        .filter(([method]) => method === 'chat.postMessage')
        .map(([, args]) => bare(args.text)),
      [
        'Could not take that attachment: stored outside Slack; upload the file itself instead.',
      ]
    );
    assert.deepEqual(requests, []);
  });
});
