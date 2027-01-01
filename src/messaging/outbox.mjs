import { z } from 'zod';

import { matchesRoles } from '#access/index.mjs';
import {
  notificationSettings,
  progressSchema,
} from '#config/sections/messaging.mjs';
import { invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { scrubText } from '#core/scrub.mjs';
import { parseInput } from '#core/validation.mjs';
import { PERSON_ROLES } from '#services/constants.mjs';
import { nameKey } from '#services/people-checks.mjs';

import {
  MESSAGE_CHARS,
  OUTBOX_NAMESPACE,
  ROUTINE_PRESETS,
} from './constants.mjs';
import { NOTIFY_KINDS, notifySchema } from './model.mjs';
import { plainText, shorten } from './style.mjs';

/** @import { OutboxEntry } from './outbox-entry.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   NotificationInput,
 *   OutboundInput,
 *   OutboundMessage,
 * } from './types.d.ts'
 */

const INTERNAL_KINDS = /** @type {const} */ ([
  ...NOTIFY_KINDS,
  'approval',
  'request',
  'brief',
  // An answer to something a person did in chat, such as a reaction.
  'reply',
  'approved',
  'rejected',
  'expired',
  'test',
]);

const scheduleFields = {
  category: notificationSettings.shape.defaults.unwrap().keyof().optional(),
  presets: z.array(progressSchema.unwrap().shape.level.unwrap()).optional(),
  reminder: z.boolean().optional(),
  requestId: z.string().optional(),
};
export const scheduleSchema = z.strictObject(scheduleFields).optional();

/**
 * Kinds Vespiary itself produces (daily brief, approval outcomes, waiting
 * requests) on top of the public ones.
 */
export const internalNotifySchema = notifySchema.extend({
  kind: z.enum(INTERNAL_KINDS).default('info'),
  ...scheduleFields,
  warningKey: z.string().optional(),
  // A note of the orchestrator: who gets it in the daily digest without a rule.
  digestFor: z.array(z.string()).optional(),
  // What the default preset does with it privately, without a rule.
  quietDefault: z.enum(['immediate', 'daily']).optional(),
  // Only trusted producers supply a separate, public summary. Never copy the DM.
  groupText: z.string().min(1).optional(),
  notificationKeys: z.array(z.string().length(32)).min(1).max(10).optional(),
  recipientRoles: z.record(z.string(), z.array(z.string())).optional(),
  mentionSenderId: z.string().optional(),
  recipientIds: z.array(z.string()).optional(),
  recipientsSelected: z.literal(true).optional(),
  ownerOnly: z.boolean().optional(),
  approvalId: z.string().optional(),
  alertEventId: z.number().int().optional(),
  projectId: z.string().optional(),
  requiredPermission: z.string().max(80).optional(),
  ref: z.string().min(4).max(8).nullable().default(null),
  replyTo: z.record(z.string(), z.string()).default({}),
});

/**
 * Snapshot the audience once. Delivery only matches immutable person IDs.
 * @param {Services} services - People directory
 * @param {OutboundMessage} message - Validated input
 * @returns
 * {Promise<{ ids: Set<string>; recipientRoles: Record<string, string[]>; }>}
 * Recipient IDs and their roles at selection time.
 */
export const snapshotAudience = async (services, message) => {
  const named = new Set(message.recipientIds);
  const ids = new Set(named);
  /** @type {Record<string, string[]>} */
  const recipientRoles = {};
  const selectors = message.to
    .flatMap(item => item.split(','))
    .map(nameKey)
    .filter(Boolean);
  const people = await services.people.list();
  for (const selector of selectors) {
    if (selector.startsWith('role:')) {
      const role = selector.slice(5);
      if (!PERSON_ROLES.some(item => item === role)) {
        throw invalid('unknown recipient role');
      }
      for (const person of people) {
        if (matchesRoles(person, [role])) {
          ids.add(person.id);
          (recipientRoles[person.id] ??= []).push(role);
        }
      }
    } else {
      const person = people.find(candidate =>
        [candidate.name, ...candidate.aliases].some(
          name => nameKey(name) === selector
        )
      );
      if (person) {
        named.add(person.id);
        ids.add(person.id);
      } else {
        throw notFound('unknown notification recipient');
      }
    }
  }
  for (const id of named) {
    delete recipientRoles[id];
  }
  return { ids, recipientRoles };
};

/** @param {Services} services - People directory
 * @param {OutboundMessage} message - Validated input
 * @returns {Promise<OutboundMessage>} Ready for storage or immediate delivery
 */
export const prepareNotification = async (services, message) => {
  const addressed = message.recipientIds !== undefined || message.to.length > 0;
  const { ids, recipientRoles } = await snapshotAudience(services, message);
  if (message.dm && !addressed) {
    throw invalid('dm needs a recipient');
  }
  return {
    ...message,
    text: scrubText(message.text, Infinity),
    title: message.title && scrubText(message.title, Infinity),
    recipientIds: addressed ? [...ids] : undefined,
    recipientsSelected: addressed ? true : undefined,
    recipientRoles,
    ownerOnly: message.ownerOnly ?? (!message.projectId && !addressed),
  };
};

/**
 * Stores a validated message in the outbox.
 *
 * @param {Services} services - Store access
 * @param {OutboundMessage} message - Message to deliver
 * @param {{ now: number, done: string[] }} options - Creation time and targets
 * that already have it
 * @returns {Promise<{ id: string }>} The outbox entry id
 */
export const put = async (services, message, { now, done }) => {
  // Older leaders strictly validate message fields. Keep the optional
  // group summary alongside the message so they can still deliver privately.
  const {
    groupText,
    category,
    presets,
    reminder,
    requestId,
    warningKey,
    digestFor,
    quietDefault,
    ...prepared
  } = await prepareNotification(services, message);
  const id = newId('mo', now);
  /** @type {OutboxEntry} */
  const entry = {
    message: prepared,
    groupText,
    warningKey,
    digestFor,
    quietDefault,
    schedule: { category, presets, reminder, requestId },
    createdAt: now,
    done,
    retryAt: 0,
    attempts: 0,
  };

  await services.kv.set(OUTBOX_NAMESPACE, id, entry, { encrypt: true });

  return { id };
};

/**
 * @param {NotificationInput} input - A public notification
 * @returns {OutboundMessage} It, validated and in its category
 */
export const parseNotification = input => {
  const message = parseInput(
    internalNotifySchema,
    parseInput(notifySchema, input, 'notification'),
    'notification'
  );

  message.text = plainText(message.text);
  message.title = message.title && plainText(message.title);

  if (message.kind === 'question' || message.kind === 'blocked') {
    message.category = 'questions';
  } else if (message.kind === 'alert') {
    message.category = message.dm || message.to.length ? 'messages' : 'errors';
  } else if (
    message.kind === 'progress' ||
    (!message.dm && !message.to.length)
  ) {
    message.category = 'progress';
    message.presets = [...ROUTINE_PRESETS];
  } else {
    // Addressed notes follow the schedule too.
    message.category = 'messages';
  }
  return message;
};

/**
 * Queues a message a person sends to people. Callable from any node: the outbox
 * lives in the shared store and the leader's messaging module delivers it,
 * retrying while a channel is down instead of dropping it, within the hourly
 * rate limit. The orchestrator's own notes go through `enqueueNote`.
 *
 * @param {Services} services - Store access
 * @param {NotificationInput} input - The notification, validated here
 * @param {{ now?: number }} [options] - Creation time (defaults to now)
 * @returns {Promise<{ id: string }>} The outbox entry id
 */
export const enqueueNotification = async (services, input, options = {}) =>
  put(services, parseNotification(input), {
    now: options.now ?? Date.now(),
    done: [],
  });

/** An approval shows what it allows, an answer all that was asked for, a
 * reminder each request that waits, and the brief is short already. */
const WHOLE_KINDS = new Set(['approval', 'reply', 'request', 'brief', 'test']);

/**
 * @param {OutboundMessage} message - One of Vespiary's own
 * @returns {string} The dashboard page that has all of it
 */
const pageOf = ({ alertEventId, requestId, kind }) => {
  if (alertEventId) {
    return '/alerts';
  }
  return requestId || kind === 'request' ? '/requests' : '/';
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
export const enqueueInternal = async (services, input, now, done = []) => {
  const message = parseInput(internalNotifySchema, input, 'notification');
  if (message.text.length > MESSAGE_CHARS && !WHOLE_KINDS.has(message.kind)) {
    const { publicUrl } = await services.settings.get('instance');
    // Mask first: half a secret no longer looks like one.
    const text = scrubText(message.text, Infinity);
    message.text = shorten(text, publicUrl, pageOf(message));
  }
  return put(services, message, { now, done });
};
