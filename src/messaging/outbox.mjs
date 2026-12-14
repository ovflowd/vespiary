import { z } from 'zod';

import { newId } from '#core/ids.mjs';
import { parseInput } from '#services/utils.mjs';

import { OUTBOX_NAMESPACE } from './constants.mjs';
import { NOTIFY_KINDS, notifySchema } from './model.mjs';

/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   NotificationInput,
 *   OutboundInput,
 *   OutboundMessage,
 *   OutboxEntry,
 * } from './types.d.ts'
 */

const INTERNAL_KINDS = /** @type {const} */ ([
  ...NOTIFY_KINDS,
  'approval',
  'request',
  'brief',
  'approved',
  'rejected',
  'expired',
  'test',
]);

/**
 * Kinds Vespiary itself produces (daily brief, approval outcomes, waiting
 * requests) on top of the public ones.
 */
export const internalNotifySchema = notifySchema.extend({
  kind: z.enum(INTERNAL_KINDS).default('info'),
  ref: z.string().min(4).max(8).nullable().default(null),
  replyTo: z.record(z.string(), z.string()).default({}),
});

/**
 * Stores a validated message in the outbox.
 *
 * @param {Services} services - Store access
 * @param {OutboundMessage} message - Message to deliver
 * @param {{ now: number, done: string[] }} options - Creation time and targets
 * that already have it
 * @returns {Promise<{ id: string }>} The outbox entry id
 */
const put = async (services, message, { now, done }) => {
  const id = newId('mo', now);
  /** @type {OutboxEntry} */
  const entry = { message, createdAt: now, done, retryAt: 0, attempts: 0 };

  await services.kv.set(OUTBOX_NAMESPACE, id, entry, { encrypt: true });

  return { id };
};

/**
 * Queues a message for the humans. Callable from any node and any slice (MCP
 * `notify_humans`, the gate, the orchestrator): the outbox lives in the shared
 * store and the leader's messaging module delivers it, retrying while a channel
 * is down instead of dropping it, within the hourly rate limit.
 *
 * @param {Services} services - Store access
 * @param {NotificationInput} input - The notification, validated here
 * @param {{ now?: number }} [options] - Creation time (defaults to now)
 * @returns {Promise<{ id: string }>} The outbox entry id
 */
export const enqueueNotification = async (services, input, options = {}) => {
  const message = parseInput(
    internalNotifySchema,
    parseInput(notifySchema, input, 'notification'),
    'notification'
  );

  return put(services, message, { now: options.now ?? Date.now(), done: [] });
};

/**
 * Queues one of Vespiary's own messages, which may use the internal kinds.
 *
 * @param {Services} services - Store access
 * @param {OutboundInput} input - The message, validated here
 * @param {number} now - Creation time
 * @param {string[]} [done] - Targets that already have it (`group:<channel>`),
 * as in {@link OutboxEntry}
 * @returns {Promise<{ id: string }>} The outbox entry id
 */
export const enqueueInternal = async (services, input, now, done = []) =>
  put(services, parseInput(internalNotifySchema, input, 'notification'), {
    now,
    done,
  });
