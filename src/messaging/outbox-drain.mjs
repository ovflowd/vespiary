import { hasErrorCode } from '#core/errors.mjs';

import {
  OUTBOX_NAMESPACE,
  OUTBOX_RETRY_MS,
  OUTBOX_TTL_MS,
} from './constants.mjs';
import { internalNotifySchema } from './outbox.mjs';
import { createSharedRunner } from './utils.mjs';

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
 * @property {Services} services - kv and approvals
 * @property {Clock} clock - Time source
 * @property {Logger} log - Logger
 * @property {() => Promise<boolean>} leading - Whether this node still leads
 * @property
 * {(message: OutboundMessage, done: Set<string>) => Promise<DeliveryResult>}
 * deliver - Delivers a message
 */

/**
 * Tells whether an approval can still be answered.
 *
 * @param {DrainDeps} deps - Services and clock
 * @param {string} ref - The approval's ref
 * @returns {Promise<boolean>} False once it was decided, expired or deleted
 */
const approvalIsOpen = async ({ services, clock }, ref) => {
  try {
    const approval = await services.approvals.get(ref);

    return approval.state === 'pending' && approval.expiresAt > clock.now();
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return false;
    }

    throw error;
  }
};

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
 * Tells whether an entry announces an approval that can no longer be answered.
 *
 * @param {DrainDeps} deps - Services and clock
 * @param {OutboxEntry} entry - The entry
 * @returns {Promise<boolean>} True to drop it
 */
const announcesClosedApproval = async (deps, entry) => {
  const { kind, ref } = entry.message;

  if (kind !== 'approval' || !ref) {
    return false;
  }

  const open = await approvalIsOpen(deps, ref);

  return !open;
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

  const closed = await announcesClosedApproval(deps, entry);

  if (closed) {
    await finishEntry(services, key, entry, done);

    return;
  }

  const result = await deps.deliver(entry.message, done);

  if (!result.pending) {
    await finishEntry(services, key, entry, done);

    return;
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
    if (
      !message.recipientIds ||
      (message.dm && !message.recipientIds.length) ||
      (!message.recipientRoles && message.to.some(item => /role:/i.test(item)))
    ) {
      await services.kv.set(OUTBOX_NAMESPACE, key, entry, { encrypt: true });
      await services.kv.set(RECOVERY, key, 'audience');
      continue;
    }
    await drainEntry(deps, key, { ...entry, message });
  }
};

/**
 * Creates the outbox drain. Concurrent callers share the running pass, so an
 * entry is never delivered twice at once.
 *
 * @param {DrainDeps} deps - Drain dependencies
 * @returns {() => Promise<void>} Starts or joins a pass
 */
export const createOutboxDrain = deps =>
  createSharedRunner(() => drainOnce(deps));
