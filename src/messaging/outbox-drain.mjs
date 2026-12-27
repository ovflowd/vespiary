import {
  OUTBOX_NAMESPACE,
  OUTBOX_RETRY_MS,
  OUTBOX_TTL_MS,
} from './constants.mjs';
import { internalNotifySchema } from './outbox.mjs';
import { createSharedRunner } from './task-runners.mjs';

const RECOVERY = 'messaging-outbox-recovery';

/** @import { Logger } from 'pino' */
/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   Clock,
 *   DeliveryResult,
 *   OutboundMessage,
 *   OutboxEntry,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} DrainDeps
 * @property {Services} services - Outbox storage
 * @property {Clock} clock - Time source
 * @property {Logger} log - Logger
 * @property {() => Promise<boolean>} leading - Whether this node still leads
 * @property
 * {(message: OutboundMessage, done: Set<string>) => Promise<DeliveryResult>}
 * deliver - Delivers a message
 */

/**
 * Tells whether an entry is a day old, after which it is dropped undelivered.
 *
 * @param {DrainDeps} deps - Logger
 * @param {OutboxEntry} entry - The entry
 * @param {number} now - Current time
 * @returns {boolean} True to drop it
 */
const expired = ({ log }, entry, now) => {
  if (now - entry.createdAt <= OUTBOX_TTL_MS) {
    return false;
  }

  log.warn(
    { kind: entry.message.kind, attempts: entry.attempts },
    'undeliverable message dropped after 24 h'
  );

  return true;
};

/**
 * Retain undelivered legacy DMs for recovery, including on expiry.
 * @param {Services} services - Store access
 * @param {string} key - Outbox key
 * @param {OutboxEntry} entry - Original entry
 * @param {Set<string>} done - Successful deliveries including this attempt
 */
const finishEntry = async (services, key, entry, done) => {
  // Migration 017 pins names without adding a role snapshot.
  // A deleted or unreachable recipient must not count as a successful send.
  const { message } = entry;
  if (
    message.dm &&
    !message.recipientRoles &&
    message.recipientIds?.some(
      id => !done.has(`dm:${id}`) && !done.has(`web:${id}`)
    )
  ) {
    await services.kv.set(
      OUTBOX_NAMESPACE,
      key,
      { ...entry, done: [...done] },
      { encrypt: true }
    );
    await services.kv.set(RECOVERY, key, 'audience');
    return;
  }

  await services.kv.delete(OUTBOX_NAMESPACE, key);
};

/**
 * Delivers one outbox entry once it is due: it is deleted once fully delivered
 * (or no longer wanted), otherwise kept with a later retry.
 *
 * @param {DrainDeps} deps - Drain dependencies
 * @param {string} key - The entry's key
 * @param {OutboxEntry} entry - The entry
 * @returns {Promise<void>}
 */
const drainEntry = async (deps, key, entry) => {
  const { services, clock } = deps;
  const now = clock.now();
  const done = new Set(entry.done);

  if (expired(deps, entry, now)) {
    await finishEntry(services, key, entry, done);

    return;
  }

  if (entry.retryAt > now) {
    return;
  }

  const result = await deps.deliver(
    { ...entry.message, groupText: entry.groupText },
    done
  );

  if (result.obsolete) {
    await services.kv.delete(OUTBOX_NAMESPACE, key);

    return;
  }

  if (!result.pending) {
    const leading = await deps.leading();
    if (leading) {
      await finishEntry(services, key, entry, done);

      return;
    }
  }

  await services.kv.set(
    OUTBOX_NAMESPACE,
    key,
    {
      ...entry,
      done: [...done],
      attempts: entry.attempts + 1,
      retryAt: result.retryAt ?? now + OUTBOX_RETRY_MS,
    },
    { encrypt: true }
  );
};

/**
 * @param {OutboundMessage} message - Stored selection
 * @returns {boolean} Whether an older entry still needs its recipients resolved.
 */
const unresolvedAudience = message =>
  (!message.recipientIds &&
    (message.dm || message.to.length > 0 || !message.recipientRoles)) ||
  (message.dm && !message.recipientRoles && !message.recipientIds?.length) ||
  (!message.recipientRoles && message.to.some(item => /role:/i.test(item)));

/**
 * @param {OutboundMessage} message - Stored selection
 * @returns {OutboundMessage} The entry with legacy broadcast selection normalized.
 */
const normalizeAudience = message => {
  // Older entries pinned all broadcasts as an empty list. An explicit
  // role selector is still identifiable by the stored selector.
  if (
    message.recipientIds?.length === 0 &&
    message.recipientRoles &&
    message.ownerOnly !== undefined &&
    !message.recipientsSelected &&
    !message.to.length &&
    !message.dm
  ) {
    message.recipientIds = undefined;
  }
  return message;
};

/**
 * Delivers every outbox entry that is due, oldest first.
 *
 * @param {DrainDeps} deps - Drain dependencies
 * @returns {Promise<void>}
 */
const drainOnce = async deps => {
  const { services, leading } = deps;
  const keys = await services.kv.keys(OUTBOX_NAMESPACE);

  for (const key of keys) {
    const lead = await leading();

    if (!lead) {
      return;
    }

    const held = await services.kv.get(RECOVERY, key);
    if (held) {
      continue;
    }
    /** @type {OutboxEntry | undefined} */
    let entry;
    try {
      entry = await services.kv.get(OUTBOX_NAMESPACE, key);
    } catch {
      await services.kv.set(RECOVERY, key, 'unreadable');
      continue;
    }
    if (entry === undefined) {
      continue;
    }
    const parsed = internalNotifySchema.safeParse(entry?.message);
    if (
      !parsed.success ||
      !Array.isArray(entry.done) ||
      !Number.isFinite(entry.createdAt)
    ) {
      await services.kv.set(RECOVERY, key, 'invalid');
      continue;
    }
    const message = parsed.data;
    if (unresolvedAudience(message)) {
      await services.kv.set(OUTBOX_NAMESPACE, key, entry, { encrypt: true });
      await services.kv.set(RECOVERY, key, 'audience');
      continue;
    }
    await drainEntry(deps, key, {
      ...entry,
      message: normalizeAudience(message),
    });
  }
};

/**
 * Creates the outbox drain. Concurrent callers share the running pass, so an
 * entry is never delivered twice at once.
 *
 * @param {DrainDeps} deps - Drain dependencies
 * @returns {{ run: () => Promise<void>, idle: () => Promise<void> }} The drain
 */
export const createOutboxDrain = deps =>
  createSharedRunner(() => drainOnce(deps));
