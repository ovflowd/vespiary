import { z } from "zod";

import { newId } from "../core/ids.js";
import { parseInput } from "../services/shared.js";
import { NOTIFY_KINDS, notifySchema } from "./model.js";

/** @import { Services } from '../services/index.js' */
/** @import { NotificationInput } from './model.js' */

export const OUTBOX_NAMESPACE = "messaging-outbox";
const INTERNAL_KINDS = /** @type {const} */ ([
  ...NOTIFY_KINDS,
  "approval",
  "request",
  "brief",
  "approved",
  "rejected",
  "expired",
  "test",
]);

/** Kinds Vespiary itself produces (daily brief, approval outcomes, waiting requests) on top of the public ones. */
export const internalNotifySchema = notifySchema.extend({
  kind: z.enum(INTERNAL_KINDS).default("info"),
  ref: z.string().min(4).max(8).nullable().default(null),
  replyTo: z.record(z.string(), z.string()).default({}),
});

/** @typedef {z.output<typeof internalNotifySchema>} OutboundMessage */

/**
 * @typedef {object} OutboxEntry
 * @property {OutboundMessage} message
 * @property {number} createdAt
 * @property {string[]} done       targets already delivered (`group:<channel>`, `dm:<person>`)
 * @property {number} retryAt
 * @property {number} attempts
 */

/**
 * @param {Services} services
 * @param {OutboundMessage} message
 * @param {number} now
 * @param {string[]} done
 */
async function put(services, message, now, done) {
  const id = newId("mo", now);
  /** @type {OutboxEntry} */
  const entry = { message, createdAt: now, done, retryAt: 0, attempts: 0 };
  await services.kv.set(OUTBOX_NAMESPACE, id, entry, { encrypt: true });
  return { id };
}

/**
 * Queues a message for the humans. Callable from any node and any slice (MCP `notify_humans`, the gate, the
 * orchestrator): the outbox lives in the shared store and the leader's messaging module delivers it, retrying while a
 * channel is down instead of dropping it, within the hourly rate limit.
 * @param {Services} services
 * @param {NotificationInput} input
 * @param {{ now?: number }} [options]
 * @returns {Promise<{ id: string }>}
 */
export async function enqueueNotification(services, input, options = {}) {
  const message = parseInput(internalNotifySchema, parseInput(notifySchema, input, "notification"), "notification");
  return put(services, message, options.now ?? Date.now(), []);
}

/**
 * Same, for Vespiary's own kinds.
 * @param {Services} services
 * @param {z.input<typeof internalNotifySchema>} input
 * @param {number} now
 * @param {string[]} [done]  targets that already have it (`group:<channel>`), as in {@link OutboxEntry}
 */
export async function enqueueInternal(services, input, now, done = []) {
  return put(services, parseInput(internalNotifySchema, input, "notification"), now, done);
}
