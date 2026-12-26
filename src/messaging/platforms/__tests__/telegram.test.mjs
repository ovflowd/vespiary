import assert from 'node:assert/strict';
/** @import { ScopedKv } from '../../types.d.ts' */
import { describe, it } from 'node:test';

import { SUBMISSION_TIMEOUT_MS } from '../../constants.mjs';
import { createPlatform } from '../telegram.mjs';
import { platformOptions, record, tick } from './fixtures/fakes.mjs';

const GROUP = '-1001234567890';
const BOT = {
  id: 999,
  username: 'vespiary_bot',
  is_bot: true,
  first_name: 'Vespiary',
};
const ALICE = {
  id: 4242,
  is_bot: false,
  first_name: 'Alice',
  last_name: 'Example',
};

/**
 * @param {{ checked?: Promise<void>, initError?: any, pollError?: any, sendError?: any[] }} [options]
 * @returns {{ lib: { Bot: new (...args: never[]) => object; }; calls: any[]; bot: () => any; }}
 */
function fakeGrammy(options = {}) {
  /** @type {any[]} */
  const calls = [];
  /** @type {any} */
  let instance = null;
  class Bot {
    /** @param {string} token @param {any} config */
    constructor(token, config) {
      this.token = token;
      this.config = config;
      /** @type {any} */
      this.middleware = null;
      this.running = false;
      /** @type {(() => void) | null} */
      this.finish = null;
      this.botInfo = /** @type {any} */ (null);
      this.api = {
        /**
         * @param {any[]} args
         * @returns {Promise<{ message_id: number; }>}
         */
        sendMessage: async (...args) => {
          calls.push(['sendMessage', ...args]);
          const next = options.sendError?.shift();
          if (next) {
            throw next;
          }
          return { message_id: 100 + calls.length };
        },
        /**
         * @param {any[]} args
         * @returns {Promise<boolean>}
         */
        setMessageReaction: async (...args) => {
          calls.push(['setMessageReaction', ...args]);
          return true;
        },
        /**
         * @param {string} id
         * @returns {Promise<{ file_id: string; file_path: string; }>}
         */
        getFile: async id => {
          if (id === 'BIG') {
            throw Object.assign(new Error('Bad Request: file is too big'), {
              error_code: 400,
            });
          }
          return { file_id: id, file_path: `voice/${id}.oga` };
        },
        getChatAdministrators: async () => [{ user: ALICE }, { user: BOT }],
        /**
         * @param {string} id
         * @returns {Promise<{ id: number; type: string; first_name: string; last_name: string; username: string; }>}
         */
        getChat: async id => ({
          id: Number(id),
          type: 'private',
          first_name: 'Alice',
          last_name: 'Example',
          username: 'alice_ex',
        }),
      };
      instance = this;
    }
    /** @param {any} fn */
    catch(fn) {
      this.onError = fn;
    }
    /** @param {any} fn */
    use(fn) {
      this.middleware = fn;
    }
    async init() {
      await options.checked;
      if (options.initError) {
        throw options.initError;
      }
      this.botInfo = BOT;
    }
    /**
     * @param {any} opts
     * @returns {Promise<void>}
     */
    start(opts) {
      calls.push(['start', opts]);
      if (options.pollError) {
        return Promise.reject(options.pollError);
      }
      this.running = true;
      opts.onStart?.(BOT);
      return new Promise(resolve => {
        this.finish = () => resolve(undefined);
      });
    }
    async stop() {
      this.running = false;
      this.finish?.();
    }
    isRunning() {
      return this.running;
    }
    /** @param {any} update */
    async feed(update) {
      await this.middleware({ update });
    }
  }
  return { lib: { Bot }, calls, bot: () => instance };
}

/**
 * @param {Parameters<typeof fakeGrammy>[0]} [options]
 * @param {Record<string, string>} [channelOptions]
 * @returns
 * {{ fake: ReturnType<typeof fakeGrammy>; platform: ReturnType<typeof createPlatform>; seen: ReturnType<typeof record>; kv: ScopedKv }}
 */
function create(options, channelOptions = {}) {
  const fake = fakeGrammy(options);
  const opts = platformOptions(
    { platform: 'telegram', group: GROUP, options: channelOptions },
    { secrets: { botToken: '123:abc' }, lib: fake.lib }
  );
  const platform = createPlatform(opts);
  const seen = record(platform);
  return { fake, platform, seen, kv: opts.kv };
}

/**
 * @param {Parameters<typeof create>} args
 * @returns {Promise<ReturnType<typeof create>>}
 */
async function setup(...args) {
  const created = create(...args);
  await created.platform.start();
  return created;
}

describe('telegram platform', () => {
  it('connects with long polling and reports the bot account', async () => {
    const { fake, platform } = await setup();
    assert.equal(platform.status().status, 'connected');
    assert.equal(platform.status().account, '@vespiary_bot');
    assert.deepEqual(fake.calls[0]?.[1].allowed_updates, [
      'message',
      'message_reaction',
      'my_chat_member',
    ]);
    assert.equal(fake.bot().token, '123:abc');
    await platform.stop();
    assert.equal(platform.status().status, 'stopped');
  });

  it('stays stopped once stopped while the token is checked', async () => {
    for (const initError of [undefined, new Error('too late')]) {
      const checked = Promise.withResolvers();
      const { fake, platform } = create({
        checked: checked.promise,
        initError,
      });
      const starting = platform.start();
      await tick();
      await platform.stop();
      checked.resolve(undefined);
      await starting;
      assert.deepEqual(fake.calls, []);
      assert.equal(platform.status().status, 'stopped');
    }
  });

  it('gives up on a server that does not answer, and names it without its login', async t => {
    const { timeout } = AbortSignal;
    const limited = t.mock.method(AbortSignal, 'timeout', () => timeout(100));
    // With the real grammY, which retries a failed connection without end.
    const platform = createPlatform(
      platformOptions(
        {
          platform: 'telegram',
          options: { apiRoot: 'http://bot:hidden@127.0.0.1:9' },
        },
        { secrets: { botToken: '123:abc' } }
      )
    );
    await platform.start();
    assert.deepEqual(limited.mock.calls[0]?.arguments, [SUBMISSION_TIMEOUT_MS]);
    const { status, detail, reason } = platform.status();
    assert.deepEqual(
      [status, detail, reason],
      ['error', 'no usable answer from http://127.0.0.1:9', null]
    );
  });

  it('sends every call to a self-hosted Bot API server', async t => {
    const { fake, seen } = await setup(undefined, {
      apiRoot: 'https://bots.example/',
    });
    assert.deepEqual(fake.bot().config, {
      client: { apiRoot: 'https://bots.example' },
    });
    const fetched = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response('data')
    );
    await fake.bot().feed({
      message: {
        message_id: 8,
        date: 1_765_000_000,
        chat: { id: Number(GROUP), type: 'supergroup', title: 'Team' },
        from: ALICE,
        voice: { file_id: 'V1' },
      },
    });
    await seen.messages[0].attachments[0].download(100);
    assert.equal(
      String(fetched.mock.calls[0]?.arguments[0]),
      'https://bots.example/file/bot123:abc/voice/V1.oga'
    );
  });

  it('reports an invalid token and a second poller', async () => {
    const bad = await setup({
      initError: Object.assign(new Error('Unauthorized'), { error_code: 401 }),
    });
    assert.deepEqual(
      [
        bad.platform.status().status,
        bad.platform.status().detail,
        bad.platform.status().reason,
      ],
      ['error', 'invalid bot token (check it with @BotFather)', 'credentials']
    );
    const malformed = await setup({
      initError: Object.assign(new Error('Not Found'), { error_code: 404 }),
    });
    assert.equal(
      malformed.platform.status().detail,
      'invalid bot token (check it with @BotFather)'
    );
    assert.equal(malformed.platform.status().reason, 'credentials');
    const twice = await setup({
      pollError: Object.assign(new Error('Conflict'), { error_code: 409 }),
    });
    await tick();
    assert.match(
      twice.platform.status().detail ?? '',
      /another process is polling/
    );
  });

  it('normalizes group messages with mentions and replies to the bot', async () => {
    const { fake, platform, seen, kv } = await setup();
    await fake.bot().feed({
      message: {
        message_id: 7,
        date: 1_765_000_000,
        chat: { id: Number(GROUP), type: 'supergroup', title: 'Team' },
        from: ALICE,
        text: '@vespiary_bot yes K7Q2',
        entities: [{ type: 'mention', offset: 0, length: 13 }],
        reply_to_message: { message_id: 5, from: BOT, text: 'Approval needed' },
      },
    });
    const [message] = seen.messages;
    assert.equal(message.chatKind, 'group');
    assert.equal(message.messageId, `${GROUP}:7`);
    assert.equal(message.text, 'yes K7Q2');
    assert.equal(message.mentionsBot, true);
    assert.deepEqual(message.sender, {
      platformId: '4242',
      displayName: 'Alice Example',
      username: null,
    });
    assert.deepEqual(message.quoted, {
      messageId: `${GROUP}:5`,
      text: 'Approval needed',
      fromBot: true,
    });
    const groups = await platform.listGroups();
    assert.deepEqual(groups, [{ id: GROUP, name: 'Team', size: null }]);
    const lastDate = await kv.get('chats');
    assert.ok(lastDate);
  });

  it('ignores other groups and bots but remembers the groups it sees', async () => {
    const { fake, platform, seen } = await setup();
    await fake.bot().feed({
      message: {
        message_id: 1,
        chat: { id: -100999, type: 'group', title: 'Other' },
        from: ALICE,
        text: 'hi',
      },
    });
    await fake.bot().feed({
      message: {
        message_id: 2,
        chat: { id: Number(GROUP), type: 'supergroup' },
        from: BOT,
      },
    });
    await fake.bot().feed({
      my_chat_member: {
        chat: { id: -100777, type: 'group', title: 'Added' },
      },
    });
    assert.equal(seen.messages.length, 0);
    const groups = await platform.listGroups();
    assert.deepEqual(
      groups.map(group => group.name),
      ['Added', 'Other']
    );
  });

  it('downloads files through the Bot API file endpoint', async t => {
    const { fake, seen } = await setup();
    /** @type {string[]} */
    const urls = [];
    t.mock.method(globalThis, 'fetch', async (/** @type {string} */ url) => {
      urls.push(String(url));
      return new Response(Buffer.from('OggS-voice'));
    });
    await fake.bot().feed({
      message: {
        message_id: 3,
        chat: { id: 4242, type: 'private' },
        from: ALICE,
        voice: { file_id: 'F1', mime_type: 'audio/ogg', file_size: 10 },
      },
    });
    const [message] = seen.messages;
    assert.equal(message.chatKind, 'dm');
    assert.equal(message.attachments[0].kind, 'voice');
    const data = await message.attachments[0].download(100);
    assert.deepEqual(data, Buffer.from('OggS-voice'));
    assert.deepEqual(urls, [
      'https://api.telegram.org/file/bot123:abc/voice/F1.oga',
    ]);
  });

  it('says why a file over 20 MB cannot be downloaded', async () => {
    const { fake, seen } = await setup();
    await fake.bot().feed({
      message: {
        message_id: 4,
        chat: { id: 4242, type: 'private' },
        from: ALICE,
        document: {
          file_id: 'F2',
          file_name: 'big.zip',
          file_size: 25 * 1024 * 1024,
        },
      },
    });
    await fake.bot().feed({
      message: {
        message_id: 5,
        chat: { id: 4242, type: 'private' },
        from: ALICE,
        document: { file_id: 'BIG' },
      },
    });
    for (const message of seen.messages) {
      await assert.rejects(message.attachments[0].download(100 * 1024 * 1024), {
        code: 'E_INVALID',
        message: /over 20 MB/,
      });
    }
    assert.equal(seen.messages.length, 2);
  });

  it('ignores the migration notice of a group that became a supergroup', async () => {
    const { fake, seen } = await setup();
    await fake.bot().feed({
      message: {
        message_id: 6,
        chat: { id: Number(GROUP), type: 'group', title: 'Team' },
        from: ALICE,
        migrate_to_chat_id: -1009999999999,
      },
    });
    assert.equal(seen.messages.length, 0);
  });

  it('turns new emoji reactions into reactions', async () => {
    const { fake, seen } = await setup();
    await fake.bot().feed({
      message_reaction: {
        chat: { id: Number(GROUP), type: 'supergroup' },
        message_id: 5,
        user: ALICE,
        date: 1,
        old_reaction: [],
        new_reaction: [{ type: 'emoji', emoji: '\u{1F44D}' }],
      },
    });
    assert.equal(seen.reactions[0]?.messageId, `${GROUP}:5`);
    assert.equal(seen.reactions[0]?.emoji, '\u{1F44D}');
  });

  it('sends HTML with mentions and replies, falling back to plain text on markup errors', async () => {
    const parseError = Object.assign(
      new Error("Bad Request: can't parse entities"),
      { error_code: 400 }
    );
    const { fake, platform } = await setup({ sendError: [null, parseError] });
    const first = await platform.sendGroup({
      text: '<b>hi</b>',
      mentions: [{ platformId: '4242', name: 'Alice <x>' }],
      replyTo: `${GROUP}:7`,
    });
    const [, chatId, text, extra] =
      fake.calls.find(call => call[0] === 'sendMessage') ?? [];
    assert.equal(chatId, GROUP);
    assert.equal(text, '<b>hi</b>\n<a href="tg://user?id=4242">Alice x</a>');
    assert.equal(extra.parse_mode, 'HTML');
    assert.equal(extra.reply_parameters.message_id, 7);
    assert.match(first.messageId, new RegExp(`^${GROUP}:\\d+$`));
    await platform.sendGroup({ text: '<b>broken &amp; fine</b>' });
    const fallback = fake.calls
      .filter(call => call[0] === 'sendMessage')
      .at(-1);
    assert.equal(fallback?.[2], 'broken & fine');
    assert.equal(fallback?.[3].parse_mode, undefined);
  });

  it('maps a refused private chat to E_FORBIDDEN', async () => {
    const refused = Object.assign(
      new Error("Forbidden: bot can't initiate conversation"),
      { error_code: 403 }
    );
    const { platform } = await setup({ sendError: [refused] });
    await assert.rejects(platform.sendDm({ to: '4242', text: 'x' }), {
      code: 'E_FORBIDDEN',
    });
  });

  it('reacts only with emoji Telegram allows bots to use', async () => {
    const { fake, platform } = await setup();
    const reacted = await platform.react({
      chatId: GROUP,
      messageId: `${GROUP}:7`,
      emoji: '\u{1F4E8}',
    });
    assert.equal(reacted, true);
    assert.deepEqual(fake.calls.at(-1), [
      'setMessageReaction',
      GROUP,
      7,
      [{ type: 'emoji', emoji: '\u{1F440}' }],
    ]);
    const unsupported = await platform.react({
      chatId: GROUP,
      messageId: `${GROUP}:7`,
      emoji: '\u{1F9A9}',
    });
    assert.equal(unsupported, false);
  });

  it("lists the group's human administrators as members", async () => {
    const { platform } = await setup();
    const members = await platform.listMembers();
    assert.deepEqual(members, [
      { platformId: '4242', displayName: 'Alice Example', admin: true },
    ]);
  });

  it('looks a user up by their chat with the bot', async () => {
    const { platform } = await setup();
    const names = await platform.describeUser('4242');
    assert.deepEqual(names, {
      displayName: 'Alice Example',
      username: 'alice_ex',
    });
  });
});
