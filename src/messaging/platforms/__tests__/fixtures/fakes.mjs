import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';

import { createLogger } from '#core/logger.mjs';

/**
 * @import {
 *   ChannelConfig,
 *   Platform,
 *   PlatformOptions,
 *   ScopedKv,
 * } from '../../../types.d.ts'
 */

export const silentLog = createLogger({ level: 'silent' });

/** @returns {ScopedKv & { data: Map<string, unknown> }} */
export function memoryKv() {
  /** @type {Map<string, unknown>} */
  const data = new Map();
  return {
    data,
    get: async key => structuredClone(data.get(key)),
    set: async (key, value) => {
      data.set(key, structuredClone(value));
    },
    delete: async key => data.delete(key),
    keys: async () => [...data.keys()].toSorted(),
    clear: async () => {
      const count = data.size;
      data.clear();
      return count;
    },
  };
}

/**
 * @param {Partial<ChannelConfig>} channel
 * @param {Partial<PlatformOptions>} [extra]
 * @returns {PlatformOptions}
 */
export function platformOptions(channel, extra = {}) {
  return {
    channel: /** @type {ChannelConfig} */ ({
      id: 'c1',
      platform: 'telegram',
      enabled: true,
      label: '',
      group: null,
      progress: true,
      commands: true,
      dm: true,
      secrets: {},
      options: {},
      ...channel,
    }),
    secrets: {},
    kv: memoryKv(),
    log: silentLog,
    paths: /** @type {any} */ ({}),
    ...extra,
  };
}

/**
 * Collects what a platform emits.
 * @param {Platform} platform
 * @returns {{ messages: any[]; reactions: any[]; statuses: any[]; }}
 */
export function record(platform) {
  /** @type {any[]} */
  const messages = [];
  /** @type {any[]} */
  const reactions = [];
  /** @type {any[]} */
  const statuses = [];
  platform.on('message', payload => messages.push(payload));
  platform.on('reaction', payload => reactions.push(payload));
  platform.on('status', payload => statuses.push(payload));
  return { messages, reactions, statuses };
}

/**
 * Lets pending promise callbacks run.
 *
 * @returns {Promise<void>}
 */
export const tick = () => setImmediate();

export { EventEmitter };
