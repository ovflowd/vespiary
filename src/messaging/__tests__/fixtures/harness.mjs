import { createLogger } from '#core/logger.mjs';
import { createProven } from '#test/proven.mjs';
import { createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { createHub } from '../../hub.mjs';
import { createPlatform as createMemoryPlatform } from '../../platforms/memory.mjs';

/** @import { Hub } from '../../hub.mjs' */
/** @import { ManualClock, TestServices } from '../../../__tests__/fixtures/types.d.ts' */
/** @import { Paths, VespiaryEvent } from '../../../core/types.d.ts' */
/** @import { SentItem } from '../../platforms/memory.mjs' */
/** @import { Services } from '../../../services/types.d.ts' */
/** @import { Store } from '../../../store/types.d.ts' */
/** @import { MemoryPlatform } from '../../platforms/memory.mjs' */
/** @import { PlatformOptions } from '../../types.d.ts' */
/** @import { Transcriber } from '../../voice.mjs' */

export const GROUP = '120363000000000001@g.us';
export const PHONES = Object.freeze({
  alice: '15555550100',
  bob: '15555550101',
  carol: '15555550102',
  dave: '15555550103',
  stranger: '15555550199',
});

const HOUR = 3_600_000;

/**
 * A hub over real services (sqlite, manual clock) whose every platform is the
 * in-memory one. People: Alice (owner), Bob (approver), Carol (member), Dave
 * (observer), all on WhatsApp.
 * @param {{ channels?: any[], messaging?: Record<string, unknown>, people?: boolean,
 *   transcriber?: Transcriber, created?: (platform: MemoryPlatform) => void,
 *   log?: ReturnType<typeof createLogger> }} [options]
 *   `created` gets every adapter before the hub starts it.
 * @returns
 * {Promise<{ hub: Hub;
 *   instances: Map<string, MemoryPlatform>;
 *   platform: (id?: string) => MemoryPlatform;
 *   setLeader(value: boolean): void;
 *   sent: (id?: string) => SentItem[];
 *   receive(message: Parameters<MemoryPlatform["memory"]["receive"]>[0], id?: string): Promise<void>;
 *   react(reaction: Parameters<MemoryPlatform["memory"]["reactTo"]>[0], id?: string): Promise<void>;
 *   settle(): Promise<void>;
 *   stop(): Promise<void>;
 *   services: Services;
 *   store: Store;
 *   storePath: string | null;
 *   clock: ManualClock;
 *   events: TestServices['events'];
 *   recorded: VespiaryEvent[];
 *   paths: Paths;
 *   nodeId: string;
 *   eventsOf(type: string): VespiaryEvent[];
 *   cleanup(): Promise<void>;
 *   [Symbol.asyncDispose](): PromiseLike<void>;
 *   }>}
 */
export async function createHarness(options = {}) {
  const t = await createTestServices({ approvals: { pollMs: 20 } });
  /** @type {Map<string, MemoryPlatform>} */
  const instances = new Map();
  /**
   * @param {PlatformOptions} platformOptions
   * @returns {MemoryPlatform}
   */
  const factory = platformOptions => {
    const platform = createMemoryPlatform(platformOptions);
    options.created?.(platform);
    instances.set(platformOptions.channel.id, platform);
    return platform;
  };
  if (options.people !== false) {
    await createProven(
      t.services,
      {
        name: 'Alice',
        roles: ['owner'],
        identities: { whatsapp: [PHONES.alice] },
      },
      t.store
    );
    await createProven(
      t.services,
      {
        name: 'Bob',
        roles: ['approver'],
        identities: { whatsapp: [PHONES.bob] },
      },
      t.store
    );
    await createProven(
      t.services,
      {
        name: 'Carol',
        roles: ['member'],
        identities: { whatsapp: [PHONES.carol] },
      },
      t.store
    );
    await createProven(
      t.services,
      {
        name: 'Dave',
        roles: ['observer'],
        identities: { whatsapp: [PHONES.dave] },
      },
      t.store
    );
  }
  let leader = true;
  await t.services.settings.update('messaging', {
    channels: (
      options.channels ?? [{ id: 'wa', platform: 'whatsapp', group: GROUP }]
    ).map(channel => ({ dm: true, ...channel })),
    ...options.messaging,
  });
  const settings = await t.services.settings.get('messaging');
  for (const channel of settings.channels) {
    await t.services.kv.set(
      'integration.terms',
      `${channel.platform}:${channel.id}`,
      { version: TERMS[channel.platform].version }
    );
  }
  const ctx = {
    config: /** @type {any} */ ({}),
    services: t.services,
    events: t.events,
    log: options.log ?? createLogger({ level: 'silent' }),
    paths: t.paths,
    nodeId: t.nodeId,
    isLeader: () => true,
    leaderEpoch: () => 1,
    verifyLeader: async () => leader,
    url: () => null,
    secrets: /** @type {any} */ ({}),
    clock: t.clock,
  };
  const factories = {
    whatsapp: factory,
    telegram: factory,
    discord: factory,
    slack: factory,
  };
  const hub = createHub(ctx, {
    factories,
    intervals: {
      outboxMs: HOUR,
      repliesMs: HOUR,
      briefMs: HOUR,
      batchMs: HOUR,
      superviseMs: HOUR,
    },
    transcriber: options.transcriber,
  });
  await hub.start();
  await waitUntil(
    () =>
      [...instances.values()].every(
        platform => platform.status().status !== 'stopped'
      ) && instances.size > 0
  );

  /**
   * Waits for the channel's inbound lane, then for the forwards it queued.
   * @param {string} id
   */
  const settleInbound = async id => {
    const runtime = hub.runtime(id);
    await runtime?.chain;
    await runtime?.forwards;
  };

  /**
   * @param {string} [id]
   * @returns {MemoryPlatform}
   */
  const platform = (id = 'wa') => {
    const found = instances.get(id);
    if (!found) {
      throw new Error(`no platform ${id}`);
    }
    return found;
  };

  return {
    ...t,
    hub,
    instances,
    platform,
    /** @param {boolean} value  false: this node was deposed and has not stopped its modules yet */
    setLeader(value) {
      leader = value;
    },
    /**
     * @param {string} [id]
     * @returns {SentItem[]}
     */
    sent: (id = 'wa') => platform(id).memory.sent,
    /**
     * Delivers an inbound message and waits until the router has handled it.
     * @param {Parameters<MemoryPlatform['memory']['receive']>[0]} message
     * @param {string} [id]
     */
    async receive(message, id = 'wa') {
      platform(id).memory.receive(message);
      await settleInbound(id);
    },
    /**
     * @param {Parameters<MemoryPlatform['memory']['reactTo']>[0]} reaction
     * @param {string} [id]
     */
    async react(reaction, id = 'wa') {
      platform(id).memory.reactTo(reaction);
      await settleInbound(id);
    },
    /** Lets event handlers run, then delivers the outbox. */
    async settle() {
      await hub.progress.idle();
      await hub.drainOutbox();
    },
    async stop() {
      await hub.stop();
      await t.cleanup();
    },
  };
}

/** @typedef {Awaited<ReturnType<typeof createHarness>>} Harness */
