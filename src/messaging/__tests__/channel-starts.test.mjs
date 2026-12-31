import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { ChannelSet } from '../channels.mjs';
import { PlatformBase } from '../platforms/base.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { ChannelConfig, HubOptions, Platform, PlatformOptions } from '../types.d.ts' */

const DISCONNECTED = 'disconnected by an admin';

/**
 * A step of a start or stop that waits until the test lets it go on.
 * @returns {{ pass: () => Promise<unknown>; reached: () => boolean; open: () => void; }}
 */
const gate = () => {
  const { promise, resolve } = Promise.withResolvers();
  let reached = false;
  return {
    pass: () => {
      reached = true;
      return promise;
    },
    reached: () => reached,
    open: () => resolve(undefined),
  };
};

/**
 * @param {string} group @param {Partial<ChannelConfig>} [extra]
 * @returns {ChannelConfig}
 */
const channelOf = (group, extra) =>
  /** @type {ChannelConfig} */ (
    /** @type {unknown} */ ({
      id: 'tg',
      platform: 'telegram',
      enabled: true,
      group,
      secrets: { botToken: 'secret:token' },
      options: {},
      ...extra,
    })
  );

/**
 * Telegram channels whose terms an owner accepted.
 *
 * @param {TestServices} t
 * @param {HubOptions} options
 * @param {() => Promise<string>} resolve - Answers every secret
 * @returns {Promise<ChannelSet>}
 */
const createChannels = async (t, options, resolve) => {
  for (const id of ['tg', 'other']) {
    await t.services.kv.set('integration.terms', `telegram:${id}`, {
      version: TERMS.telegram.version,
    });
  }
  return new ChannelSet({
    ctx: /** @type {any} */ ({
      ...t,
      services: { ...t.services, secrets: { resolve } },
    }),
    log: createLogger({ level: 'silent' }),
    options,
    messaging: () => /** @type {any} */ ({ channels: [channelOf('a')] }),
    running: () => true,
    router: /** @type {any} */ ({}),
    leading: async () => true,
  });
};

describe('a channel stopped or changed while it starts', () => {
  /** @type {TestServices} */
  let t;
  /** @type {ChannelSet} */
  let channels;
  /** @type {Record<'secrets' | 'library' | 'stopping', ReturnType<typeof gate>>} */
  let gates;
  /** The groups of the adapters that are connected. @type {string[]} */
  let live;
  /** @type {Error | null} */
  let failure;

  /** Loads its library first, so an early stop has no connection to close. */
  class SlowPlatform extends PlatformBase {
    platform = /** @type {const} */ ('telegram');
    capabilities = { reactions: true, pairing: false, members: true };
    /** @param {PlatformOptions} options */
    constructor({ channel }) {
      super();
      this.group = String(channel.group);
    }
    async start() {
      await gates.library.pass();
      if (failure) {
        throw failure;
      }
      live.push(this.group);
      this.setStatus('connected');
    }
    async stop() {
      if (live.includes(this.group)) {
        await gates.stopping.pass();
        live = live.filter(group => group !== this.group);
      }
      this.setStatus('stopped');
    }
  }

  beforeEach(async () => {
    t = await createTestServices();
    live = [];
    failure = null;
    gates = { secrets: gate(), library: gate(), stopping: gate() };
    const factories = {
      /**
       * @param {PlatformOptions} options
       * @returns {Platform}
       */
      telegram: options => /** @type {any} */ (new SlowPlatform(options)),
    };
    channels = await createChannels(t, { factories }, async () => {
      await gates.secrets.pass();
      return 'token';
    });
    await channels.reconcile([channelOf('a')]);
  });

  afterEach(async () => {
    openAll();
    await channels.stopAll();
    await t.cleanup();
  });

  const openAll = () => {
    for (const step of Object.values(gates)) {
      step.open();
    }
  };

  /** Lets every start go on, and any late one finish. */
  const settle = async () => {
    openAll();
    for (let turn = 0; turn < 20; turn += 1) {
      // Behind what a start asks the store, which answers from its thread.
      await t.store.get('SELECT 1');
    }
  };

  /** @param {keyof typeof gates} step */
  const reach = async step => {
    for (const earlier of /** @type {const} */ (['secrets', 'library'])) {
      if (earlier === step) {
        break;
      }
      gates[earlier].open();
    }
    await waitUntil(() => gates[step].reached(), { what: step });
  };

  const status = () => {
    const { status: state, detail } = channels.describe(channelOf('a'));
    return [state, detail];
  };

  for (const step of /** @type {const} */ (['secrets', 'library'])) {
    it(`keeps only the changed channel (at its ${step})`, async () => {
      await reach(step);
      await channels.reconcile([channelOf('b')]);
      await settle();
      assert.deepEqual(live, ['b']);
      assert.deepEqual(status(), ['connected', null]);
    });

    it(`stays disconnected, and connects once asked (at its ${step})`, async () => {
      await reach(step);
      await channels.disconnect('tg');
      await settle();
      assert.deepEqual(live, []);
      assert.deepEqual(status(), ['stopped', DISCONNECTED]);
      await channels.connect('tg');
      assert.deepEqual(live, ['a']);
      assert.deepEqual(status(), ['connected', null]);
    });

    it(`restarts into one connection (at its ${step})`, async () => {
      await reach(step);
      const runtime = channels.require('tg');
      const restarted = channels.restart(runtime);
      await settle();
      await restarted;
      assert.deepEqual(live, ['a']);
      assert.deepEqual(status(), ['connected', null]);
    });

    it(`leaves nothing connected when all stop (at its ${step})`, async () => {
      await reach(step);
      await channels.stopAll();
      await settle();
      assert.deepEqual(live, []);
    });
  }

  it('stays disconnected when the start fails afterwards', async () => {
    failure = new Error('bad option');
    await reach('library');
    await channels.disconnect('tg');
    await settle();
    assert.deepEqual(status(), ['stopped', DISCONNECTED]);
  });

  it('stays disconnected when a restart was waiting for the old connection', async () => {
    await reach('library');
    gates.library.open();
    await waitUntil(() => live.length === 1, { what: 'the connection' });
    const restarted = channels.restart(channels.require('tg'));
    await reach('stopping');
    await channels.disconnect('tg');
    await settle();
    await restarted;
    assert.deepEqual(live, []);
    assert.deepEqual(status(), ['stopped', DISCONNECTED]);
  });
});

describe('a Telegram channel whose server does not answer', () => {
  it('holds up neither its correction nor another channel', async test => {
    const t = await createTestServices();
    const limit = new AbortController();
    test.mock.method(AbortSignal, 'timeout', () => limit.signal);
    const wrong = { apiRoot: 'https://wrong.example' };
    let waiting = 0;
    class Bot {
      botInfo = { id: 1, username: 'bot' };
      api = { config: { use() {} } };
      /** @param {string} _token @param {{ client: { apiRoot: string } }} config */
      constructor(_token, { client }) {
        this.answers = client.apiRoot !== wrong.apiRoot;
      }
      catch() {}
      use() {}
      /** @param {AbortSignal} [signal] */
      async init(signal) {
        if (!this.answers) {
          waiting += 1;
          await new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', reject);
          });
        }
      }
      /** @param {{ onStart: () => void }} options */
      async start({ onStart }) {
        onStart();
      }
    }
    const channels = await createChannels(
      t,
      { libs: { telegram: { Bot } } },
      async () => 'token'
    );
    test.after(async () => {
      await channels.stopAll();
      await t.cleanup();
    });
    const other = channelOf('b', { id: 'other' });

    await channels.reconcile([channelOf('a', { options: wrong })]);
    await waitUntil(() => waiting === 1, { what: 'the first start' });
    // As accepting the terms, connecting and the supervisor do.
    void channels.serialized(
      () => channels.restart(channels.require('tg')),
      'restart failed'
    );
    await waitUntil(() => waiting === 2, { what: 'the restart' });
    const changed = channels.serialized(
      () => channels.reconcile([channelOf('a'), other]),
      'change failed'
    );
    limit.abort();
    await changed;
    await waitUntil(
      () =>
        [channelOf('a'), other].every(
          channel => channels.describe(channel).status === 'connected'
        ),
      { what: 'both channels' }
    );
  });
});
