import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { waitUntil } from '#test/wait.mjs';

/** @import { MemoryPlatform } from '../platforms/memory.mjs' */
/** @import { Harness } from './fixtures/harness.mjs' */
/** @import { SettingsEntry } from '../../services/settings-types.d.ts' */
/** @import { Hub } from '../hub.mjs' */
/** @import { SentItem } from '../platforms/memory.mjs' */
/** @import { Services } from '../../services/types.d.ts' */
/** @import { Store } from '../../store/types.d.ts' */
/** @import { ManualClock, TestServices } from '../../__tests__/fixtures/types.d.ts' */
/** @import { Paths, VespiaryEvent } from '../../core/types.d.ts' */

const constants = await import('../constants.mjs');

const STOP_MS = 1000;

// Mocked before the hub loads: how long it waits runs on no timer a test could
// move.
mock.module('../constants.mjs', {
  namedExports: { ...constants, PLATFORM_STOP_MS: STOP_MS },
});

const { createHarness, GROUP } = await import('./fixtures/harness.mjs');

/** @type {{ platform: MemoryPlatform, running: boolean }[]} Every one started */
let bots = [];
/** Runs when an adapter is made, before the hub starts it. */
let made = () => {};
/** What the next bot's start waits for. */
let connecting = Promise.resolve();
/** What a running bot's stop waits for. */
let closing = Promise.resolve();
/** Ends whatever a test holds up. */
let release = () => {};
/** @type {Harness | null} */
let h = null;

afterEach(async () => {
  release();
  await h?.stop();
  h = null;
  bots = [];
  made = () => {};
  connecting = Promise.resolve();
  closing = Promise.resolve();
});

/**
 * Makes an adapter whose start and stop a test can hold up. A stop does not end
 * a start that is under way, as with an adapter that still loads its library.
 *
 * @param {MemoryPlatform} platform
 */
const created = platform => {
  const start = platform.start.bind(platform);
  const stop = platform.stop.bind(platform);
  const bot = { platform, running: false };
  platform.start = async () => {
    bots.push(bot);
    platform.setStatus('connecting');
    await connecting;
    await start();
    bot.running = true;
  };
  platform.stop = async () => {
    if (bot.running) {
      await closing;
    }
    await stop();
    bot.running = false;
  };
  made();
};

/** @returns {Promise<void>} What to wait for until `release` is called */
const held = () => {
  const { promise, resolve } = /** @type {PromiseWithResolvers<void>} */ (
    Promise.withResolvers()
  );
  release = resolve;
  return promise;
};

/**
 * @param {Record<string, unknown>} [extra]
 * @returns {{ id: string; platform: string; group: string; secrets: { botToken: string; }; }[]} The channel settings.
 */
const channels = (extra = {}) => [
  {
    id: 'tg',
    platform: 'telegram',
    group: GROUP,
    secrets: { botToken: '123:abc' },
    ...extra,
  },
];

/**
 * A hub with one bot, connected.
 *
 * @returns {Promise<{ hub: Hub; instances: Map<string, MemoryPlatform>; platform: (id?: string) => MemoryPlatform; setLeader(value: boolean): void; sent: (id?: string) => SentItem[]; receive(message: Parameters<MemoryPlatform["memory"]["receive"]>[0], id?: string): Promise<void>; react(reaction: Parameters<MemoryPlatform["memory"]["reactTo"]>[0], id?: string): Promise<void>; settle(): Promise<void>; stop(): Promise<void>; services: Services; store: Store; storePath: string | null; clock: ManualClock; events: TestServices['events']; recorded: VespiaryEvent[]; paths: Paths; nodeId: string; eventsOf(type: string): VespiaryEvent[]; cleanup(): Promise<void>; [Symbol.asyncDispose](): PromiseLike<void>; change: (extra: Record<string, unknown>) => Promise<SettingsEntry>; hang(): Promise<void>; stopping: () => Promise<void>; settlesAs(status: string): Promise<void>; }>} The hub and its test controls.
 */
const start = async () => {
  h = await createHarness({
    people: false,
    channels: channels(),
    messaging: { web: { enabled: false } },
    created,
  });
  const harness = h;
  const { hub, services } = harness;
  await waitUntil(() => hub.describe('tg').status === 'connected');

  /**
   * @param {Record<string, unknown>} extra  Saved; the hub hears of it by itself
   * @returns {Promise<SettingsEntry>} The saved setting.
   */
  const change = extra =>
    services.settings.update('messaging', { channels: channels(extra) });

  return {
    ...harness,
    change,
    /** Changes the settings; the bot this starts connects once released. */
    async hang() {
      connecting = held();
      await change({ options: { step: 1 } });
      await waitUntil(() => bots.length === 2, { what: 'the next bot' });
      connecting = Promise.resolve();
    },
    /**
     * Waits until the hub has told the bot to stop.
     *
     * @returns {Promise<void>} Settles once the bot is told to stop.
     */
    stopping: () => waitUntil(() => hub.runtime('tg')?.platform === null),
    /**
     * Waits for a status, then checks that it was recorded and that no bot runs
     * but the hub's own.
     * @param {string} status
     */
    async settlesAs(status) {
      await waitUntil(() => hub.describe('tg').status === status, {
        what: `the channel to be ${status}`,
      });
      for (let turn = 0; turn < 10; turn++) {
        await setImmediate();
      }
      const own = hub.runtime('tg')?.platform;
      const running = bots.filter(bot => bot.running);
      assert.equal(running.length, own ? 1 : 0, 'bots that run');
      assert.equal(running[0]?.platform, own ?? undefined);
      assert.equal(hub.describe('tg').status, status);
      const event = await services.eventsLog.latest('messaging.status');
      assert.equal(event?.data.status, status, 'the status recorded last');
    },
  };
};

/** @typedef {Awaited<ReturnType<typeof start>>} Started */

/**
 * What may happen while a channel starts, and its status afterwards.
 *
 * @type {[what: string, status: string, act: (started: Started) => Promise<unknown>][]}
 */
const INTERRUPTIONS = [
  [
    'the settings change',
    'connected',
    async ({ hub, change }) => {
      await change({ options: { step: 2 } });
      await hub.reconcile();
    },
  ],
  ['an admin connects it', 'connected', ({ hub }) => hub.connect('tg')],
  ['an admin disconnects it', 'stopped', ({ hub }) => hub.disconnect('tg')],
  ['the hub stops', 'stopped', ({ hub }) => hub.stop()],
];

describe('one bot per channel', () => {
  for (const [what, second] of Object.entries({
    'only the label': { options: { step: 1 }, label: 'Team' },
    'what it connects with': { options: { step: 2 } },
  })) {
    it(`runs one after two changes while the old one stops, the second to ${what}`, async () => {
      const { hub, change, settlesAs } = await start();
      closing = held();
      await change({ options: { step: 1 } });
      await change(second);
      release();
      await hub.reconcile();
      await settlesAs('connected');
      // The old one, and at most one for each way to connect.
      assert.ok(bots.length <= 1 + second.options.step, `${bots.length} bots`);
      await hub.stop();
      await settlesAs('stopped');
    });
  }

  for (const phase of ['its token resolves', 'it connects']) {
    for (const hangs of [false, true]) {
      for (const [what, status, act] of INTERRUPTIONS) {
        it(`leaves no bot behind when ${what} while ${phase}${hangs ? ', which hangs' : ''}`, async () => {
          const started = await start();
          const { services, change, settlesAs } = started;
          if (phase === 'it connects') {
            await started.hang();
          } else {
            const { resolve } = services.secrets;
            const done = held();
            let waiting = false;
            services.secrets.resolve = async ref => {
              waiting = true;
              await done;
              return resolve(ref);
            };
            await change({ options: { step: 1 } });
            await waitUntil(() => waiting);
          }

          const acted = act(started);
          await (hangs ? acted : setImmediate());
          release();
          await acted;
          await settlesAs(status);
        });
      }
    }
  }

  it('stops at once a bot whose start hangs', async () => {
    const { hub, hang, settlesAs } = await start();
    await hang();
    const began = performance.now();
    await hub.disconnect('tg');
    assert.ok(performance.now() - began < STOP_MS / 2);
    assert.equal(bots[1]?.platform.status().status, 'stopped');
    release();
    await settlesAs('stopped');
  });

  it('leaves alone a bot that still connects when an admin connects it', async () => {
    const { hub, hang, settlesAs } = await start();
    await hang();
    const began = performance.now();
    const view = await hub.connect('tg');
    assert.ok(performance.now() - began < STOP_MS / 2);
    assert.equal(view.status, 'connecting');
    release();
    await settlesAs('connected');
    assert.equal(bots.length, 2);
  });

  it('does not start an adapter whose channel stopped while it was made', async () => {
    const { hub, change, settlesAs } = await start();
    /** @type {Promise<unknown> | null} */
    let disconnected = null;
    made = () => {
      disconnected = hub.disconnect('tg');
    };
    await change({ options: { step: 1 } });
    await waitUntil(() => disconnected);
    await disconnected;
    await settlesAs('stopped');
    assert.equal(bots.length, 1);
  });

  it('keeps a disconnected channel stopped when its start fails later', async () => {
    const { hub, change, settlesAs } = await start();
    /** @type {PromiseWithResolvers<void>} */
    const { promise, reject } = Promise.withResolvers();
    connecting = promise;
    await change({ options: { step: 1 } });
    await waitUntil(() => bots.length === 2);
    await hub.disconnect('tg');
    reject(new Error('no route to host'));
    await settlesAs('stopped');
  });

  for (const lookup of ['token', 'terms review']) {
    it(`keeps a disconnected channel stopped when its ${lookup} turns out to be missing`, async () => {
      const { hub, services, change, settlesAs } = await start();
      const done = held();
      let waiting = false;
      const missing = async () => {
        waiting = true;
        await done;
        return null;
      };
      if (lookup === 'token') {
        services.secrets.resolve = missing;
      } else {
        services.kv.get = missing;
      }
      await change({ options: { step: 1 } });
      await waitUntil(() => waiting);
      await hub.disconnect('tg');
      release();
      await settlesAs('stopped');
      assert.equal(hub.describe('tg').detail, 'disconnected by an admin');
    });
  }

  for (const when of ['before', 'while']) {
    it(`keeps a channel stopped that an admin disconnects ${when} its settings change`, async () => {
      const { hub, change, stopping, settlesAs } = await start();
      if (when === 'before') {
        await hub.disconnect('tg');
        await change({ options: { step: 1 } });
      } else {
        closing = held();
        await change({ options: { step: 1 } });
        await stopping();
        await hub.disconnect('tg');
        release();
      }
      await hub.reconcile();
      await settlesAs('stopped');
      const { manualDown, detail } = hub.describe('tg');
      assert.equal(manualDown, true);
      assert.equal(detail, 'disconnected by an admin');
      await hub.connect('tg');
      await settlesAs('connected');
      assert.deepEqual(hub.runtime('tg')?.config.options, { step: 1 });
    });
  }

  it('does not start a bot again that an admin disconnects while it restarts', async () => {
    const { hub, settlesAs } = await start();
    closing = held();
    bots[0]?.platform.memory.setStatus('error', 'polling stopped');
    const connected = hub.connect('tg');
    await setImmediate();
    await hub.disconnect('tg');
    release();
    await connected;
    await settlesAs('stopped');
  });

  it('records the bot that runs when an earlier disconnect ends late', async () => {
    const { hub, settlesAs } = await start();
    closing = held();
    const disconnected = hub.disconnect('tg');
    await hub.connect('tg');
    release();
    await disconnected;
    await settlesAs('connected');
  });

  it('does not start a bot that an admin connects while the hub stops', async () => {
    const { hub, settlesAs } = await start();
    closing = held();
    const stopped = hub.stop();
    await setImmediate();
    const connected = hub.connect('tg');
    release();
    await Promise.allSettled([stopped, connected]);
    await settlesAs('stopped');
  });

  it('changes and stops a channel whose restart hangs', async () => {
    const { hub, clock, change, settlesAs } = await start();
    bots[0]?.platform.memory.setStatus('error', 'polling stopped');
    clock.advance(31_000);
    connecting = held();
    void hub.supervise();
    await waitUntil(() => bots.length === 2);
    await change({ options: { step: 1 } });
    await waitUntil(() => bots.length === 3, { what: 'the next bot' });
    await hub.stop();
    release();
    await settlesAs('stopped');
  });
});
