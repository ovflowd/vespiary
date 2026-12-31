import { z } from 'zod';

import { approvesByGroup } from '#access/groups.mjs';
import { can } from '#access/index.mjs';
import { NOTIFICATION_TEXT_LIMIT } from '#core/constants.mjs';
import { TRUSTED_ROLES } from '#services/constants.mjs';

import { MAX_MENTIONED } from './constants.mjs';

/** @import { Principal } from '#access/groups.mjs' */
/** @import { Person } from '#services/types.d.ts' */

const PLATFORM_LABELS = Object.freeze({
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  discord: 'Discord',
  slack: 'Slack',
  memory: 'Memory',
  web: 'Dashboard chat',
});

const sender = z.strictObject({
  platformId: z.string().trim().min(1).max(200),
  lid: z
    .string()
    .regex(/^[1-9]\d*@lid$/)
    .optional(),
  phoneLid: z
    .string()
    .regex(/^[1-9]\d*@lid$/)
    .optional(),
  displayName: z.string().max(200).nullable(),
  username: z.string().max(200).nullable().optional(),
});

const platformAttachment = z.strictObject({
  kind: z.enum(['file', 'image', 'audio', 'voice', 'video']),
  mime: z.string().max(200).nullable(),
  size: z.number().int().min(0).nullable(),
  name: z.string().max(500).nullable(),
  download: z.custom(
    value => typeof value === 'function',
    'download must be a function'
  ),
  stored: z.custom(value => typeof value === 'object').optional(),
});

const forwardedMessage = z.strictObject({
  from: z
    .string()
    .transform(name => name.slice(0, 200))
    .nullable(),
  text: z.string().transform(text => text.slice(0, 8000)),
});

/**
 * Platform events are validated like any other boundary: a library update must
 * not smuggle in odd shapes.
 */
export const platformMessageSchema = z.strictObject({
  chatKind: z.enum(['group', 'dm']),
  chatId: z.string().min(1).max(300),
  messageId: z.string().min(1).max(300),
  sender,
  text: z.string().transform(text => text.slice(0, 8000)),
  attachments: z.array(platformAttachment).max(10).default([]),
  forwarded: z
    .array(forwardedMessage)
    .default([])
    .transform(messages => messages.slice(0, 10)),
  quoted: z
    .strictObject({
      messageId: z.string().max(300),
      text: z.string().transform(text => text.slice(0, 2000)),
      fromBot: z.boolean(),
    })
    .nullable()
    .default(null),
  mentionsBot: z.boolean().default(false),
  at: z.number().int().min(0),
});

export const platformReactionSchema = z.strictObject({
  chatKind: z.enum(['group', 'dm']),
  chatId: z.string().min(1).max(300),
  messageId: z.string().min(1).max(300),
  sender,
  emoji: z.string().min(1).max(32),
  at: z.number().int().min(0),
});

/**
 * No `approval` and no `ref`: a message bound to an approval is answerable by a
 * quote or a reaction, so only Vespiary's own announcement may carry one, never
 * text the orchestrator wrote.
 */
export const NOTIFY_KINDS = /** @type {const} */ ([
  'info',
  'question',
  'blocked',
  'alert',
  'progress',
]);

/**
 * What other slices (MCP `notify_humans`, the gate, the orchestrator) hand to
 * messaging.
 */
export const notifySchema = z.strictObject({
  kind: z.enum(NOTIFY_KINDS).default('info'),
  text: z.string().trim().min(1).max(NOTIFICATION_TEXT_LIMIT),
  to: z.array(z.string().trim().min(1).max(64)).max(MAX_MENTIONED).default([]),
  dm: z.boolean().default(false),
  channel: z.string().min(1).max(64).nullable().default(null),
  title: z.string().trim().min(1).max(120).nullable().default(null),
});

/**
 * Tells whether a person may send files: owners, and whoever may approve
 * somewhere. For a list of actions from before groups it stays the role that
 * decides.
 *
 * @param {Principal} person - The person
 * @returns {boolean} True when they may
 */
export const isTrusted = person =>
  approvesByGroup(person) ||
  person.roles.some(role =>
    /** @type {readonly string[]} */ (TRUSTED_ROLES).includes(role)
  );

/**
 * Tells whether a person may answer approvals: owners and approvers, or anyone
 * whose own permissions say so. The approvals service checks the project too.
 *
 * @param {Pick<Person, 'roles' | 'permissions'>} person - Roles and own
 * permissions
 * @returns {boolean} True when they may approve somewhere
 */
export const mayApprove = person => can(person, 'job.approve');

/**
 * Tells whether a person holds the owner role.
 *
 * @param {{ roles: readonly string[] }} person - Person with their roles
 * @returns {boolean} True for owners
 */
export const isOwner = person => can(person, 'instance.owner');

/**
 * The product name of a platform, as people know it.
 *
 * @param {string} platform - Platform id, such as `whatsapp`
 * @returns {string} Its display name, or the id itself when unknown
 */
export const platformLabel = platform =>
  Object.hasOwn(PLATFORM_LABELS, platform)
    ? PLATFORM_LABELS[/** @type {keyof typeof PLATFORM_LABELS} */ (platform)]
    : platform;

/**
 * The first id a person has on a platform, if any. On the dashboard's own
 * chat it is the person's id: whoever is in People can be reached there.
 *
 * @param {{ id: string, identities: Partial<Record<string, string[]>> } | null}
 * person - Person, or null when unknown
 * @param {string} platform - Platform id the identity is for
 * @returns {string | null} Their platform id, or null when they have none there
 */
export const identityOn = (person, platform) => {
  if (platform === 'web') {
    return person?.id ?? null;
  }

  return person?.identities[platform]?.[0] ?? null;
};
