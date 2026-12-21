import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createPlatform } from '../slack.mjs';
import {
  EventEmitter,
  memoryKv,
  platformOptions,
  record,
} from './fixtures/fakes.mjs';

const USERS = new Map([
  ['U1', { is_bot: false, is_admin: true, profile: { display_name: 'Alice' } }],
  ['U3', { is_bot: false, real_name: 'Carol' }],
]);

const CHANNEL = 'C0123456789';
const BOT_USER = 'U0BOT';

/** @param {{ startError?: any, openError?: any }} [options] */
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
      this.stopped = false;
      this.webClientOptions = {
        /** @type {import('@slack/web-api').FetchFunction} */
        fetch: async (url, init) => {
          const args = new URLSearchParams(String(init?.body));
          const method = new URL(url).pathname.split('/').at(-1);
          if (method === 'conversations.open') {
            if (options.openError) {
              return Response.json({ ok: false, error: options.openError });
            }
            return Response.json({
              ok: true,
              channel: { id: `D_${args.get('users')}` },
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
        /** @param {string} method @param {any} args */
        apiCall: async (method, args) => {
          calls.push([method, args]);
          return {
            channel: args.channel,
            ts: `17650000${calls.length}.000100`,
          };
        },
        conversations: {
          /** @param {any} args */
          list: async args =>
            args.cursor
              ? { channels: [{ id: 'C2', name: 'alpha', num_members: 2 }] }
              : {
                  channels: [{ id: CHANNEL, name: 'team', num_members: 5 }],
                  response_metadata: { next_cursor: 'n' },
                },
          /** Two pages: the second member page comes after the cursor. */
          /** @param {{ cursor?: string }} args */
          members: async args =>
            args.cursor === 'm2'
              ? { members: ['U3'] }
              : {
                  members: ['U1', BOT_USER, 'U2'],
                  response_metadata: { next_cursor: 'm2' },
                },
        },
        users: {
          /** @param {{ user: string }} args */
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
    async start() {
      if (options.startError) {
        throw options.startError;
      }
    }
    async stop() {
      this.stopped = true;
    }
  }
  return { lib: { App, SocketModeReceiver }, calls, app: () => instance };
}

/**
 * @param {Parameters<typeof fakeBolt>[0]} [options]
 * @param {ReturnType<typeof memoryKv>} [kv] the channel's store, shared to
 * simulate a restart
 */
async function setup(options, kv = memoryKv()) {
  const fake = fakeBolt(options);
  const platform = createPlatform(
    platformOptions(
      { platform: 'slack', group: CHANNEL },
      { secrets: { botToken: 'xoxb-1', appToken: 'xapp-1' }, lib: fake.lib, kv }
    )
  );
  const seen = record(platform);
  await platform.start();
  return { fake, platform, seen, kv };
}

describe('slack platform', () => {
  it('starts in Socket Mode and reports the account', async () => {
    const { fake, platform } = await setup();
    assert.equal(platform.status().status, 'connected');
    assert.equal(platform.status().account, 'vespiary@home');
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

  it('normalizes person messages and ignores bots, edits and other channels', async () => {
    const { fake, seen } = await setup();
    const handle = fake.app().handlers.message;
    assert.ok(handle);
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

  it('downloads files with the bot token', async t => {
    const { fake, seen } = await setup();
    /** @type {any[]} */
    const requests = [];
    t.mock.method(
      globalThis,
      'fetch',
      async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
        requests.push({ url, headers: init.headers });
        return new Response('data');
      }
    );
    await fake.app().handlers.message?.({
      event: {
        channel: CHANNEL,
        user: 'U1',
        ts: '5',
        subtype: 'file_share',
        files: [
          {
            mimetype: 'image/png',
            url_private_download: 'https://files.slack.com/a.png',
          },
        ],
      },
    });
    const data = await seen.messages[0].attachments[0].download(100);
    assert.deepEqual(data, Buffer.from('data'));
    assert.deepEqual(requests[0].headers, { authorization: 'Bearer xoxb-1' });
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
    const handle = fake.app().handlers.message;
    assert.ok(handle);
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
