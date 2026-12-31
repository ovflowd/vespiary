import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
/** @import { ScopedKv } from '../../types.d.ts' */
import { describe, it } from 'node:test';
import { inspect } from 'node:util';

import { Bot as GrammyBot } from 'grammy';

import { waitUntil } from '#test/wait.mjs';

import { SUBMISSION_TIMEOUT_MS } from '../../constants.mjs';
import { createPlatform } from '../telegram.mjs';
import { platformOptions, record, tick } from './fixtures/fakes.mjs';

/** @import { RequestListener } from 'node:http' */
/** @import { TestContext } from 'node:test' */
/** @import { AddressInfo } from 'node:net' */
/** @import { PlatformOptions } from '../../types.d.ts' */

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
const API_ROOT = 'https://bots.example';
const API_ROOT_WITH_LOGIN = 'https://bot:hidden@bots.example';

/**
 * @param {{ init?: Promise<void>, initError?: any, pollError?: any, sendError?: any[] }} [options]
 * @returns {{ lib: { Bot: new (...args: never[]) => { init(): Promise<void> }; }; calls: any[]; bot: () => any; }}
 */
function fakeGrammy(options = {}) {
  /** @type {any[]} */
  const calls = [];
  /** @type {any} */
  let instance = null;
  class Bot {
    /** @param {string} token */
    constructor(token) {
      this.token = token;
      /** @type {any} */
      this.middleware = null;
      this.running = false;
      /** @type {(() => void) | null} */
      this.finish = null;
      this.botInfo = /** @type {any} */ (null);
      this.api = {
        config: { use() {} },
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
      await options.init;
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
 * The real grammY, whose requests stay in this process.
 * @param {(method: string, init: any) => unknown} answer - Result of a call
 * @returns {{ lib: { Bot: new (token: string, config?: any) => GrammyBot }; urls: string[]; }} A library whose bot records the requested URLs.
 */
function localGrammy(answer) {
  /** @type {string[]} */
  const urls = [];
  /**
   * @param {string} url @param {any} init
   * @returns {Promise<{ json: () => Promise<{ ok: boolean; result: unknown; }>; }>} A response holding the given result.
   */
  const fetch = async (url, init) => {
    urls.push(url);
    const result = await answer(url.slice(url.lastIndexOf('/') + 1), init);
    return { json: async () => ({ ok: true, result }) };
  };
  class LocalBot extends GrammyBot {
    /** @param {string} token @param {any} [config] */
    constructor(token, config) {
      super(token, { ...config, client: { ...config?.client, fetch } });
    }
  }
  return { lib: { Bot: LocalBot }, urls };
}

/**
 * A web server on this machine, closed after the test.
 * @param {TestContext} t
 * @param {RequestListener} listener
 * @returns {Promise<string>} The server's address.
 */
async function serve(t, listener) {
  const server = createServer(listener).listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const { port } = /** @type {AddressInfo} */ (server.address());
  return `http://127.0.0.1:${port}`;
}

/**
 * @param {any} lib @param {Record<string, unknown>} [options]
 * @returns {PlatformOptions} The options of the platform under test.
 */
const optionsFor = (lib, options = {}) =>
  platformOptions(
    { platform: 'telegram', group: GROUP, options },
    { secrets: { botToken: '123:abc' }, lib }
  );

/**
 * @param {Parameters<typeof fakeGrammy>[0] & { apiRoot?: string }} [options]
 * @returns {Promise<{ fake: ReturnType<typeof fakeGrammy>; platform: ReturnType<typeof createPlatform>; seen: ReturnType<typeof record>; kv: ScopedKv; }>} The fake library, platform and records, after start.
 */
async function setup({ apiRoot, ...options } = {}) {
  const fake = fakeGrammy(options);
  const opts = optionsFor(fake.lib, { apiRoot });
  const platform = createPlatform(opts);
  const seen = record(platform);
  await platform.start();
  return { fake, platform, seen, kv: opts.kv };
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

  for (const [apiRoot, root] of [
    [API_ROOT, API_ROOT],
    [`${API_ROOT}/`, API_ROOT],
    ['', 'https://api.telegram.org'],
    [undefined, 'https://api.telegram.org'],
  ]) {
    it(`sends every request to ${root} with apiRoot ${JSON.stringify(apiRoot)}`, async t => {
      const update = {
        update_id: 1,
        message: {
          message_id: 3,
          chat: { id: 4242, type: 'private' },
          from: ALICE,
          voice: { file_id: 'F1', file_size: 10 },
        },
      };
      let polls = 0;
      const { lib, urls } = localGrammy((method, { body, signal }) => {
        if (method === 'getUpdates' && JSON.parse(body).limit !== 1) {
          polls += 1;
          return polls === 1
            ? [update]
            : new Promise((_resolve, reject) =>
                signal.addEventListener('abort', reject)
              );
        }
        /** @type {Record<string, unknown>} */
        const results = {
          getMe: BOT,
          getFile: { file_path: 'voice/F1.oga' },
          sendMessage: { message_id: 8 },
        };
        return results[method] ?? [];
      });
      t.mock.method(globalThis, 'fetch', async (/** @type {string} */ url) => {
        urls.push(url);
        return new Response('OggS-voice');
      });
      const platform = createPlatform(optionsFor(lib, { apiRoot }));
      t.after(() => platform.stop());
      const seen = record(platform);
      await platform.start();
      await waitUntil(() => seen.messages.length === 1);
      assert.equal(platform.status().status, 'connected');
      assert.equal(
        platform.status().detail,
        root === API_ROOT ? `through ${API_ROOT}` : null
      );
      await platform.sendDm({ to: '4242', text: 'hi' });
      await seen.messages[0].attachments[0].download(100);
      await platform.stop();
      assert.deepEqual(
        [...new Set(urls)].toSorted(),
        [
          'bot123:abc/deleteWebhook',
          'bot123:abc/getFile',
          'bot123:abc/getMe',
          'bot123:abc/getUpdates',
          'bot123:abc/sendMessage',
          'file/bot123:abc/voice/F1.oga',
        ].map(path => `${root}/${path}`)
      );
    });
  }

  it('gives up on a server that does not answer, and names it without its login', async t => {
    const limit = new AbortController();
    const timeout = t.mock.method(AbortSignal, 'timeout', () => limit.signal);
    const { lib, urls } = localGrammy(() => {
      if (limit.signal.aborted) {
        return BOT;
      }
      throw new Error('connect ECONNREFUSED');
    });
    const platform = createPlatform(
      optionsFor(lib, { apiRoot: API_ROOT_WITH_LOGIN })
    );
    const started = platform.start();
    await waitUntil(() => urls.length > 1);
    assert.deepEqual(timeout.mock.calls[0]?.arguments, [SUBMISSION_TIMEOUT_MS]);
    assert.equal(platform.status().status, 'connecting');
    limit.abort();
    await started;
    assert.equal(platform.status().status, 'error');
    assert.equal(platform.status().detail, `no usable answer from ${API_ROOT}`);
  });

  it('refuses an address without http:// or https://', async () => {
    const { lib, urls } = localGrammy(() => BOT);
    const platform = createPlatform(
      optionsFor(lib, { apiRoot: 'bots.example:8081' })
    );
    await platform.start();
    assert.equal(platform.status().status, 'error');
    assert.equal(
      platform.status().detail,
      'apiRoot must start with http:// or https://'
    );
    assert.deepEqual(urls, []);
  });

  it('does not follow a redirect with the token', async t => {
    const limit = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => limit.signal);
    /** @type {(string | undefined)[]} */
    const leaked = [];
    const other = await serve(t, ({ url }, response) => {
      leaked.push(url);
      response.end(JSON.stringify({ ok: true, result: BOT }));
    });
    let redirects = 0;
    const apiRoot = await serve(t, ({ url }, response) => {
      redirects += 1;
      response.writeHead(308, { location: `${other}${url}` }).end();
    });
    const platform = createPlatform(
      optionsFor({ Bot: GrammyBot }, { apiRoot })
    );
    const started = platform.start();
    await waitUntil(() => redirects > 1);
    limit.abort();
    await started;
    await platform.stop();
    assert.deepEqual(leaked, []);
  });

  it('keeps the token and the login out of the error of a failed request', async () => {
    let down = false;
    const { lib, urls } = localGrammy((method, { signal }) => {
      if (down) {
        throw new Error(`request to ${urls.at(-1)} failed: ECONNREFUSED`);
      }
      return method === 'getUpdates'
        ? new Promise((_resolve, reject) =>
            signal.addEventListener('abort', reject)
          )
        : BOT;
    });
    const platform = createPlatform(
      optionsFor(lib, { apiRoot: API_ROOT_WITH_LOGIN })
    );
    await platform.start();
    await waitUntil(() => platform.status().status === 'connected');
    down = true;
    await assert.rejects(platform.stop(), error => {
      const shown = inspect(error);
      assert.doesNotMatch(shown, /123:abc|hidden/);
      assert.match(shown, /ECONNREFUSED/);
      return true;
    });
  });

  it('stays stopped when it was stopped while grammY loads', async t => {
    t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort());
    const apiRoot = await serve(t, (_request, response) => response.end());
    const platform = createPlatform(optionsFor(undefined, { apiRoot }));
    const started = platform.start();
    await platform.stop();
    await started;
    assert.equal(platform.status().status, 'stopped');
  });

  it('stays stopped when it was stopped while connecting', async () => {
    for (const initError of [undefined, new Error('too late')]) {
      /** @type {PromiseWithResolvers<void>} */
      const answer = Promise.withResolvers();
      const fake = fakeGrammy({ init: answer.promise, initError });
      const platform = createPlatform(optionsFor(fake.lib));
      const started = platform.start();
      await tick();
      await platform.stop();
      answer.resolve();
      await started;
      assert.deepEqual(fake.calls, []);
      assert.equal(platform.status().status, 'stopped');
    }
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

  it('does not poll once it was stopped while it checked the token', async () => {
    /** @type {PromiseWithResolvers<void>} */
    const answer = Promise.withResolvers();
    const fake = fakeGrammy();
    class SlowBot extends fake.lib.Bot {
      async init() {
        await answer.promise;
        await super.init();
      }
    }
    const platform = createPlatform(
      platformOptions({ platform: 'telegram' }, { lib: { Bot: SlowBot } })
    );
    const started = platform.start();
    await tick();
    await platform.stop();
    answer.resolve();
    await started;
    assert.deepEqual(fake.calls, []);
    assert.equal(platform.status().status, 'stopped');
  });
});
