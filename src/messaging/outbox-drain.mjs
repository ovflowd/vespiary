import { MINUTE_MS } from '#core/constants.mjs';

import {
  OUTBOX_NAMESPACE,
  OUTBOX_RETRY_MS,
  OUTBOX_TTL_MS,
} from './constants.mjs';
import { internalNotifySchema, scheduleSchema } from './outbox.mjs';
import { createSharedRunner } from './task-runners.mjs';

/** @import { Hub } from './hub.mjs' */
/** @import { Batch, Pending } from './schedule.mjs' */

const RECOVERY = 'messaging-outbox-recovery';

/** @import { Logger } from 'pino' */
/** @import { OutboxEntry } from './outbox-entry.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   Clock,
 *   DeliveryResult,
 *   OutboundMessage,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} DrainDeps
 * @property {Services} services - Outbox storage
 * @property {Hub} hub - Schedule and brief
 * @property {Clock} clock - Time source
 * @property {Logger} log - Logger
 * @property {() => Promise<boolean>} leading - Whether this node still leads
 * @property
 * {(message: OutboundMessage, done: Set<string>, batch: Batch) => Promise<DeliveryResult>}
 * deliver - Delivers a message
 * @property {(items:Pending[])=>Promise<void>} flush - Deliver due digests
 */

/**
 * A digest may wait a day plus quiet hours before its first attempt.
 * Give delayed deliveries an extra two days, including DST changes.
 *
 * @param {DrainDeps} deps - Logger
 * @param {OutboxEntry} entry - The entry
 * @param {number} now - Current time
 * @returns {boolean} True to drop it
 */
const expired = ({ log }, entry, now) => {
  if (now - entry.createdAt <= OUTBOX_TTL_MS * (entry.deferred ? 3 : 1)) {
    return false;
  }

  log.warn(
    { kind: entry.message.kind, attempts: entry.attempts },
    'undeliverable message expired'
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
 * @param {OutboxEntry} entry - The entry
 * @returns {OutboundMessage} Its message with what is stored beside it
 */
const messageOf = ({
  message,
  schedule,
  groupText,
  warningKey,
  digestFor,
  quietDefault,
}) => ({
  ...message,
  ...schedule,
  groupText,
  warningKey,
  digestFor,
  quietDefault,
});

/**
 * Delivers one outbox entry once it is due: it is deleted once fully delivered
 * (or no longer wanted), otherwise kept with a later retry.
 *
 * @param {DrainDeps} deps - Drain dependencies
 * @param {string} key - The entry's key
 * @param {OutboxEntry} entry - The entry
 * @param {{items:Pending[],finish:(()=>Promise<void>)[]}} pass - Deferred deliveries
 */
const drainEntry = async (deps, key, entry, pass) => {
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

  const before = pass.items.length;
  const batch = {
    items: pass.items,
    createdAt: entry.createdAt,
    held: entry.held,
  };
  const result = await deps.deliver(messageOf(entry), done, batch);

  const delayed = pass.items.length > before;
  /** Persist successful targets only after the combined sends finish. */
  const finish = async () => {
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
        held: batch.held,
        deferred: entry.deferred || delayed,
        done: [...done],
        attempts: entry.attempts + 1,
        retryAt: result.retryAt ?? now + OUTBOX_RETRY_MS,
      },
      { encrypt: true }
    );
  };
  if (delayed) {
    pass.finish.push(finish);
  } else {
    await finish();
  }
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

  /** @type {{items:Pending[],finish:(()=>Promise<void>)[]}} */
  const pass = { items: [], finish: [] };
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
    const schedule = scheduleSchema.safeParse(entry?.schedule);
    if (
      !parsed.success ||
      !schedule.success ||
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
    await drainEntry(
      deps,
      key,
      {
        ...entry,
        message: normalizeAudience(message),
        schedule: schedule.data,
      },
      pass
    );
  }
  await deps.flush(pass.items);
  for (const finish of pass.finish) {
    await finish();
  }
};

/**
 * Creates the outbox drain. Concurrent callers share the running pass, so an
 * entry is never delivered twice at once.
 *
 * @param {DrainDeps} deps - Drain dependencies
 * @returns {{ run: () => Promise<void>, idle: () => Promise<void> }} The drain
 */
export const createOutboxDrain = deps => {
  let checked = -1;
  return createSharedRunner(async () => {
    // When daily items and the overview are both enabled, collect the
    // overview in this pass even if the brief timer has not ticked yet.
    const minute = Math.floor(deps.clock.now() / MINUTE_MS);
    if (minute !== checked && deps.hub.messagingSettings().notifications) {
      checked = minute;
      const leading = await deps.leading();
      if (leading) {
        await deps.hub.sendBrief();
      }
    }
    await drainOnce(deps);
  });
};
