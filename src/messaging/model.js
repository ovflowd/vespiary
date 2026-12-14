import { z } from "zod";

import { TRUSTED_ROLES } from "../services/people.js";

/**
 * @typedef {'whatsapp' | 'telegram' | 'discord' | 'slack' | 'memory'} PlatformName
 * @typedef {'connecting' | 'connected' | 'needs_pairing' | 'error' | 'stopped'} ChannelStatus
 * @typedef {'file' | 'image' | 'audio' | 'voice' | 'video'} AttachmentKind
 * @typedef {import('../config/settings.js').Settings['messaging']} MessagingSettings
 * @typedef {MessagingSettings['channels'][number]} ChannelConfig
 */

/**
 * An attachment as a platform announces it: nothing is downloaded until the router decides the sender may send it.
 * @typedef {object} PlatformAttachment
 * @property {AttachmentKind} kind
 * @property {string | null} mime     as declared by the sender (never trusted)
 * @property {number | null} size     as declared by the sender (never trusted)
 * @property {string | null} name     the sender's file name, only ever shown sanitized
 * @property {(maxBytes: number) => Promise<Buffer>} download  rejects with E_INVALID `too_large` past `maxBytes`
 */

/**
 * @typedef {object} Sender
 * @property {string} platformId   the id people.identities stores for this platform (WhatsApp: phone digits)
 * @property {string | null} displayName
 */

/**
 * @typedef {object} PlatformMessage
 * @property {'group' | 'dm'} chatKind
 * @property {string} chatId
 * @property {string} messageId      opaque, unique within the channel
 * @property {Sender} sender
 * @property {string} text
 * @property {PlatformAttachment[]} attachments
 * @property {{ messageId: string, text: string, fromBot: boolean } | null} quoted
 * @property {boolean} mentionsBot
 * @property {number} at
 */

/**
 * @typedef {object} PlatformReaction
 * @property {'group' | 'dm'} chatKind
 * @property {string} chatId
 * @property {string} messageId      the message that was reacted to
 * @property {Sender} sender
 * @property {string} emoji
 * @property {number} at
 */

/**
 * @typedef {object} Attachment
 * @property {AttachmentKind} kind
 * @property {string} mime
 * @property {number} size
 * @property {string} name      generated file name
 * @property {string} path
 * @property {string} original  sanitized sender file name ('' when none)
 */

/**
 * The normalized inbound message (spec §12) once the router has identified the sender and stored attachments.
 * @typedef {Omit<PlatformMessage, 'attachments'> & { channelId: string, platform: PlatformName,
 *   attachments: Attachment[] }} InboundMessage
 */

/**
 * @typedef {object} Mention
 * @property {string} platformId
 * @property {string} name
 */

/**
 * @typedef {object} GroupInfo
 * @property {string} id
 * @property {string} name
 * @property {number | null} size
 */

/**
 * @typedef {object} MemberInfo
 * @property {string} platformId
 * @property {string | null} displayName
 * @property {boolean} admin
 */

/**
 * @typedef {object} PairingInfo
 * @property {ChannelStatus} status
 * @property {string | null} qr          raw QR payload, rendered by the API as SVG or terminal text
 * @property {string | null} code        phone-number pairing code (WhatsApp)
 * @property {number | null} expiresInSec
 */

/**
 * @typedef {object} StatusInfo
 * @property {ChannelStatus} status
 * @property {string | null} detail
 * @property {number} since
 * @property {string | null} [account]   who the bot is (phone, @username, workspace)
 */

/**
 * @typedef {object} PlatformCapabilities
 * @property {boolean} reactions
 * @property {boolean} pairing
 * @property {boolean} members
 */

/**
 * The adapter contract every platform implements (spec §12).
 * @typedef {object} Platform
 * @property {PlatformName} platform
 * @property {PlatformCapabilities} capabilities
 * @property {() => Promise<void>} start
 * @property {() => Promise<void>} stop        idempotent
 * @property {() => StatusInfo} status
 * @property {(message: { text: string, mentions?: Mention[], replyTo?: string | null }) => Promise<{ messageId: string }>} sendGroup
 * @property {(message: { to: string, text: string, chatId?: string | null }) => Promise<{ messageId: string }>} sendDm
 *   rejects with E_FORBIDDEN when the platform refuses to reach that person privately
 * @property {(reaction: { chatId: string, messageId: string, emoji: string }) => Promise<boolean>} react
 * @property {() => Promise<GroupInfo[]>} listGroups
 * @property {() => Promise<MemberInfo[]>} listMembers
 * @property {(options?: { phone?: string | null }) => Promise<PairingInfo>} [pairing]
 *   opens a pairing window and waits briefly for a QR (or a phone-number code)
 * @property {() => PairingInfo} [pairingState]   the current QR or code, without side effects
 * @property {() => Promise<void>} [logout]   forget the linked session (WhatsApp)
 * @property {(event: 'message' | 'reaction' | 'status', listener: (payload: any) => void) => void} on
 */

/**
 * @typedef {object} ScopedKv
 * @property {(key: string) => Promise<any>} get
 * @property {(key: string, value: unknown) => Promise<void>} set
 * @property {(key: string) => Promise<boolean>} delete
 * @property {() => Promise<string[]>} keys
 * @property {() => Promise<number>} clear
 */

/**
 * @typedef {object} PlatformOptions
 * @property {ChannelConfig} channel
 * @property {Record<string, string>} secrets   resolved plaintext of `channel.secrets`
 * @property {ScopedKv} kv                       encrypted, namespaced to this channel, shared by the cluster
 * @property {import('pino').Logger} log
 * @property {import('../core/paths.js').Paths} paths
 * @property {any} [lib]                         library surface override (tests inject fakes here)
 */

/** @typedef {(options: PlatformOptions) => Platform} PlatformFactory */

const sender = z.strictObject({
  platformId: z.string().trim().min(1).max(200),
  displayName: z.string().max(200).nullable(),
});

const platformAttachment = z.strictObject({
  kind: z.enum(["file", "image", "audio", "voice", "video"]),
  mime: z.string().max(200).nullable(),
  size: z.number().int().min(0).nullable(),
  name: z.string().max(500).nullable(),
  download: z.custom((value) => typeof value === "function", "download must be a function"),
});

/** Platform events are validated like any other boundary: a library update must not smuggle in odd shapes. */
export const platformMessageSchema = z.strictObject({
  chatKind: z.enum(["group", "dm"]),
  chatId: z.string().min(1).max(300),
  messageId: z.string().min(1).max(300),
  sender,
  text: z.string().transform((text) => text.slice(0, 8000)),
  attachments: z.array(platformAttachment).max(10).default([]),
  quoted: z
    .strictObject({
      messageId: z.string().max(300),
      text: z.string().transform((text) => text.slice(0, 2000)),
      fromBot: z.boolean(),
    })
    .nullable()
    .default(null),
  mentionsBot: z.boolean().default(false),
  at: z.number().int().min(0),
});

export const platformReactionSchema = z.strictObject({
  chatKind: z.enum(["group", "dm"]),
  chatId: z.string().min(1).max(300),
  messageId: z.string().min(1).max(300),
  sender,
  emoji: z.string().min(1).max(32),
  at: z.number().int().min(0),
});

/**
 * No `approval` and no `ref`: a message bound to an approval is answerable by a quote or a reaction, so only
 * Vespiary's own announcement may carry one, never text the orchestrator wrote.
 */
export const NOTIFY_KINDS = /** @type {const} */ (["info", "question", "blocked", "alert", "progress"]);

/** What other slices (MCP `notify_humans`, the gate, the orchestrator) hand to messaging. */
export const notifySchema = z.strictObject({
  kind: z.enum(NOTIFY_KINDS).default("info"),
  text: z.string().trim().min(1).max(6000),
  to: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
  dm: z.boolean().default(false),
  channel: z.string().min(1).max(64).nullable().default(null),
  title: z.string().trim().min(1).max(120).nullable().default(null),
});

/** @typedef {z.output<typeof notifySchema>} Notification */
/** @typedef {z.input<typeof notifySchema>} NotificationInput */

/**
 * Who may answer approvals, send files and manage the queue from chat.
 * @param {{ roles: readonly string[] }} person
 */
export const isTrusted = (person) =>
  person.roles.some((role) => /** @type {readonly string[]} */ (TRUSTED_ROLES).includes(role));

/** @param {{ roles: readonly string[] }} person */
export const isOwner = (person) => person.roles.includes("owner");

/** @param {string} platform */
export const platformLabel = (platform) =>
  ({ whatsapp: "WhatsApp", telegram: "Telegram", discord: "Discord", slack: "Slack", memory: "Memory" })[platform] ??
  platform;
