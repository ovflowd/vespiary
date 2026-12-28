import { afterEach } from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { App } from '@slack/bolt';
import * as Discord from 'discord.js';

import { enqueueNotification } from '../outbox.mjs';
import {
  EventEmitter,
  platformOptions,
} from '../platforms/__tests__/fixtures/fakes.mjs';
import { createPlatform as discordPlatform } from '../platforms/discord.mjs';
import { createPlatform as slackPlatform } from '../platforms/slack.mjs';
import { createPlatform as telegramPlatform } from '../platforms/telegram.mjs';

/** @import { createPlatform as createDiscord } from '../platforms/discord.mjs' */
/** @import { SentDmItem, SentGroupItem } from '../platforms/memory.mjs' */
/** @import { createPlatform as createSlack } from '../platforms/slack.mjs' */
/** @import { createPlatform as createTelegram } from '../platforms/telegram.mjs' */
/** @import { ClientOptions } from 'discord.js' */
/** @import { TestContext } from 'node:test' */
/** @import { Harness } from './fixtures/harness.mjs' */

const { Events, GatewayIntentBits, Partials } = Discord;

/**
 * What a chat answer says, without the header and time every message has
 * (style.test.mjs checks those).
 * @param {string} text - A sent message
 * @returns {string} The body of a reply, or the text as it is
 */
export const bare = text =>
  text
    .replace(/^\u{1F4AC} (?:\*\*|\*|<b>)Reply(?:\*\*|\*|<\/b>)\n/u, '')
    .replace(/\n\n(?:_|<i>)\d{2}:\d{2} [^_<\n]+(?:_|<\/i>)$/u, '');

/**
 * Stops the active harness and clears the test file's reference after each test.
 * @param {() => Harness | null} getHarness - Reads the active harness
 * @param {() => void} clearHarness - Clears the active harness
 */
function cleanupHarness(getHarness, clearHarness) {
  afterEach(async () => {
    await getHarness()?.stop();
    clearHarness();
  });
}

/**
 * @param {Harness} harness
 * @returns {SentGroupItem[]}
 */
const groups = (harness, id = 'wa') =>
  harness.sent(id).filter(item => item.type === 'group');
/**
 * @param {Harness} harness
 * @returns {SentDmItem[]}
 */
const dms = (harness, id = 'wa') =>
  harness.sent(id).filter(item => item.type === 'dm');

/**
 * @param {Harness} harness
 * @param {Parameters<typeof enqueueNotification>[1]} input
 */
async function notify(harness, input) {
  await enqueueNotification(harness.services, input, {
    now: harness.clock.now(),
  });
  await harness.hub.drainOutbox();
}

/**
 * Runs the real adapters over fake clients with controllable transport delays.
 * @param {'Discord user lookup' | 'Discord DM lookup' | 'Discord HTTP retry' | 'Telegram HTML rejection'} boundary - Where to pause
 * @param {() => Promise<void>} pause - Point at which access changes
 * @param {string[]} sent - Delivered content
 * @returns {ReturnType<typeof createTelegram> | ReturnType<typeof createDiscord>}
 */
const pausedAdapter = (boundary, pause, sent) => {
  const discord = boundary !== 'Telegram HTML rejection';
  let requests = 0;
  /**
   * @param {string} url - The fake request URL
   * @param {{body?: unknown}} init - The serialized message payload
   * @returns {Promise<Response>}
   */
  const makeRequest = async (url, init) => {
    requests += 1;
    if (boundary === 'Discord HTTP retry' && requests === 1) {
      await pause();
      return new Response(null, { status: 503 });
    }
    const payload = JSON.parse(String(init.body));
    sent.push(payload.content);
    return Response.json({ id: '1' });
  };
  class Client extends EventEmitter {
    rest = { request: async () => {} };
    /** @param {ClientOptions} options - REST transport */
    constructor(options) {
      super();
      this.request = options.rest?.makeRequest ?? makeRequest;
    }
    /**
     * @param {{content: string}} payload - Discord message
     * @returns {Promise<any>}
     */
    send = async payload => {
      const url = 'https://discord.test/messages';
      const options = { method: 'POST', body: JSON.stringify(payload) };
      const response = await this.request(url, options);
      if (response.status === 503) {
        const retried = await this.request(url, options);
        return retried.json();
      }
      return response.json();
    };
    createDM = async () => {
      if (boundary === 'Discord DM lookup') {
        await pause();
      }
      return { send: this.send };
    };
    users = {
      fetch: async () => {
        if (boundary === 'Discord user lookup') {
          await pause();
        }
        return {
          createDM: this.createDM,
          send: async (/** @type {{content: string}} */ payload) => {
            const target = await this.createDM();
            return target.send(payload);
          },
        };
      },
    };
    login = async () => this.emit(Events.ClientReady, {});
    destroy = async () => {};
  }
  class Bot {
    botInfo = { id: 1 };
    api = {
      config: { use: () => {} },
      /** @param {string} chatId - Destination
       * @param {string} text - Telegram message
       * @param {{parse_mode?: string}} options - Message formatting
       * @returns {Promise<{ message_id: number; }>}
       */
      sendMessage: async (chatId, text, options) => {
        if (options.parse_mode === 'HTML') {
          await pause();
          throw Object.assign(new Error("can't parse entities"), {
            error_code: 400,
          });
        }
        sent.push(text);
        return { message_id: 1 };
      },
    };
    catch = () => {};
    use = () => {};
    init = async () => {};
    /**
     * @param {{onStart: () => void}} options - Startup callback
     * @returns {Promise<void>}
     */
    start = async options => options.onStart();
    isRunning = () => false;
  }
  const opts = platformOptions(
    { platform: discord ? 'discord' : 'telegram' },
    {
      lib: discord
        ? {
            Client,
            Events,
            GatewayIntentBits,
            Partials,
            DefaultRestOptions: { makeRequest },
          }
        : { Bot },
    }
  );
  return discord ? discordPlatform(opts) : telegramPlatform(opts);
};

/**
 * Runs Bolt's HTTP client with a fake receiver and one retried content request.
 * @param {TestContext} test - The current test
 * @param {() => Promise<void>} pause - Point at which access changes
 * @param {string[]} sent - Delivered content
 * @param {object} [config] - HTTP retry and transport overrides
 * @param {number} [config.retries] - HTTP retries the SDK can attempt
 * @param {string | null} [config.group] - Group configured on the adapter
 * @param {(path: string, signal?: AbortSignal | null) => Promise<Response | undefined>} [config.respond] - Overrides a Slack response
 * @returns {ReturnType<typeof createSlack>}
 */
const pausedSlack = (
  test,
  pause,
  sent,
  { retries = 1, group = null, respond } = {}
) => {
  class SocketModeReceiver {
    client = new EventEmitter();
    init() {}
    async start() {}
    async stop() {}
  }
  class RetryingApp extends App {
    /** @param {ConstructorParameters<typeof App>[0]} options - App configuration */
    constructor(options = {}) {
      super({
        ...options,
        tokenVerificationEnabled: false,
        clientOptions: {
          ...options.clientOptions,
          retryConfig: { retries, minTimeout: 0 },
        },
      });
    }
  }
  let requests = 0;
  test.mock.method(
    globalThis,
    'fetch',
    async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      const path = new URL(url).pathname;
      const response = await respond?.(path, init.signal);
      if (response) {
        return response;
      }
      switch (path) {
        case '/api/auth.test':
          return Response.json({ ok: true, user_id: 'UBOT' });
        case '/api/conversations.open':
          return Response.json({ ok: true, channel: { id: 'D456' } });
        case '/api/chat.postMessage': {
          requests += 1;
          if (requests === 1) {
            await pause();
            return new Response(null, { status: 503 });
          }
          sent.push(new URLSearchParams(String(init.body)).get('text') ?? '');
          return Response.json({ ok: true, channel: 'D456', ts: '1' });
        }
        default:
          throw new Error(`Unexpected Slack request: ${url}`);
      }
    }
  );
  return slackPlatform(
    platformOptions(
      { platform: 'slack', group },
      {
        secrets: { botToken: 'xoxb-fake', appToken: 'xapp-fake' },
        lib: { App: RetryingApp, SocketModeReceiver },
      }
    )
  );
};

/**
 * Observes completion without keeping the test process alive for the timeout.
 *
 * @param {Promise<unknown>} operation - The running operation
 * @returns {Promise<boolean>} Whether the operation completed first
 */
export const settlesBeforeTimeout = operation =>
  Promise.race([
    (async () => {
      await operation;

      return true;
    })(),
    setTimeout(1000, false, { ref: false }),
  ]);

export {
  cleanupHarness,
  Events,
  dms,
  groups,
  notify,
  pausedAdapter,
  pausedSlack,
};
