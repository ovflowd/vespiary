import type { Logger } from 'pino';
import type { z } from 'zod';

import type { Settings } from '#config/types.d.ts';
import type { EventBus } from '#core/events.mjs';
import type { Paths } from '#core/types.d.ts';
import type {
  NotificationVisibility,
  Person,
  PersonAction,
  Platform as ChatPlatform,
  Services,
} from '#services/types.d.ts';

import type { DEFAULT_INTERVALS, STATUS_REASONS } from './constants.mjs';
import type { DirectMessage } from './direct-message.d.ts';
import type { Hub } from './hub.mjs';
import type { notifySchema } from './model.mjs';
import type { internalNotifySchema } from './outbox.mjs';
import type { Transcriber } from './voice.mjs';

export type PlatformName = ChatPlatform | 'memory' | 'web';

export type ChannelStatus =
  | 'connecting'
  | 'connected'
  | 'needs_pairing'
  | 'error'
  | 'stopped';

/** Why a channel is in its status, for programs (see `STATUS_REASONS`). */
export type StatusReason = (typeof STATUS_REASONS)[number];

export type AttachmentKind = 'file' | 'image' | 'audio' | 'voice' | 'video';

export type ChatKind = 'group' | 'dm';

export type MessagingSettings = Settings['messaging'];

export type ChannelConfig = MessagingSettings['channels'][number];

export interface Clock {
  now(): number;
}

/**
 * An attachment as a platform announces it: nothing is downloaded until the
 * router decides the sender may send it.
 */
export interface PlatformAttachment {
  kind: AttachmentKind;
  /** As declared by the sender (never trusted). */
  mime: string | null;
  /** As declared by the sender (never trusted). */
  size: number | null;
  /** The sender's file name, only ever shown sanitized. */
  name: string | null;
  /** Rejects with E_INVALID `too_large` past `maxBytes`. */
  download(maxBytes: number): Promise<Buffer>;
  /** A file the dashboard chat stored and checked already: kept as is. */
  stored?: Attachment;
}

export interface Sender {
  /**
   * The id people.identities stores for this platform. On WhatsApp that is the
   * phone number's digits, or the LID (`…@lid`) when WhatsApp keeps the number
   * back.
   */
  platformId: string;
  displayName: string | null;
  /** WhatsApp account resolved to this number by its directory. */
  lid?: string;
  /** The sender's handle, without `@`, where the platform has one. */
  username?: string | null;
}

export interface QuotedMessage {
  messageId: string;
  text: string;
  fromBot: boolean;
}

export interface PlatformMessage {
  chatKind: ChatKind;
  chatId: string;
  /** Opaque, unique within the channel. */
  messageId: string;
  sender: Sender;
  /** Only what the sender wrote: commands and approval answers are read here. */
  text: string;
  attachments: PlatformAttachment[];
  /**
   * Messages the sender passed on instead of writing them. `from` is who wrote
   * one first, as the platform names them: shown, never trusted.
   */
  forwarded: { from: string | null; text: string }[];
  quoted: QuotedMessage | null;
  mentionsBot: boolean;
  at: number;
}

export interface PlatformReaction {
  chatKind: ChatKind;
  chatId: string;
  /** The message that was reacted to. */
  messageId: string;
  sender: Sender;
  emoji: string;
  at: number;
}

export interface Attachment {
  kind: AttachmentKind;
  mime: string;
  size: number;
  /** Generated file name. */
  name: string;
  path: string;
  /** Sanitized sender file name ('' when none). */
  original: string;
}

export type StoredAttachment =
  | { ok: true; file: Attachment }
  | { ok: false; reason: string };

export interface StoreAttachmentOptions {
  maxBytes: number;
  types: readonly string[];
  dir: string;
  at: number;
}

export interface Mention {
  platformId: string;
  name: string;
}

export interface GroupInfo {
  id: string;
  name: string;
  size: number | null;
}

/** What a platform's directory calls a user. */
export interface UserNames {
  displayName: string | null;
  /** The handle, without `@`, where the platform has one. */
  username: string | null;
}

export interface MemberInfo {
  platformId: string;
  displayName: string | null;
  admin: boolean;
}

export interface PairingInfo {
  status: ChannelStatus;
  /** Raw QR payload, rendered by the API as SVG or terminal text. */
  qr: string | null;
  /** Phone-number pairing code (WhatsApp). */
  code: string | null;
  expiresInSec: number | null;
}

export interface StatusInfo {
  status: ChannelStatus;
  detail: string | null;
  reason?: StatusReason | null;
  since: number;
  /** Who the bot is (phone, @username, workspace). */
  account?: string | null;
  /**
   * Whether a device is linked, on a platform that pairs one (WhatsApp);
   * unset on the others.
   */
  linked?: boolean | null;
}

export interface PlatformCapabilities {
  reactions: boolean;
  pairing: boolean;
  members: boolean;
}

export interface GroupMessage {
  text: string;
  mentions?: Mention[];
  replyTo?: string | null;
}

export type { DirectMessage };
export interface ReactionRequest {
  chatId: string;
  messageId: string;
  emoji: string;
}

export interface SentMessage {
  messageId: string;
}

export type PlatformEvent = 'message' | 'reaction' | 'status';

/** The adapter contract every platform implements (spec §12). */
export interface Platform {
  platform: PlatformName;
  capabilities: PlatformCapabilities;
  start(): Promise<void>;
  /** Idempotent. */
  stop(): Promise<void>;
  status(): StatusInfo;
  sendGroup(message: GroupMessage): Promise<SentMessage>;
  /** Rejects with E_FORBIDDEN when the platform refuses to reach that person privately. */
  sendDm(message: DirectMessage): Promise<SentMessage>;
  react(reaction: ReactionRequest): Promise<boolean>;
  listGroups(): Promise<GroupInfo[]>;
  listMembers(): Promise<MemberInfo[]>;
  canDm?(id: string): Promise<boolean>;
  /** Resolve the current account for a private phone link. */
  resolveDmAccount?(chatId: string): Promise<string | undefined>;
  /** Refresh sender resolution after a verified private phone link. */
  rememberPrivateAccount?(chatId: string, account: string): void;
  /** Looks a user up in the platform's directory; null when it cannot. */
  describeUser?(platformId: string): Promise<UserNames | null>;
  /** Opens a pairing window and waits briefly for a QR (or a phone-number code). */
  pairing?(options?: { phone?: string | null }): Promise<PairingInfo>;
  /** The current QR or code, without side effects. */
  pairingState?(): PairingInfo;
  /** Forgets the linked session (WhatsApp). */
  logout?(): Promise<void>;
  on(event: PlatformEvent, listener: (payload: any) => void): void;
}

/** An adapter that pairs a device: WhatsApp's, or the memory one in tests. */
export type PairingPlatform = Platform &
  Required<Pick<Platform, 'pairing' | 'pairingState' | 'logout'>>;

export interface ScopedKv {
  get(key: string): Promise<any>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  keys(): Promise<string[]>;
  clear(): Promise<number>;
}

export interface PlatformOptions {
  channel: ChannelConfig;
  /** Resolved plaintext of `channel.secrets`. */
  secrets: Record<string, string>;
  /** Encrypted, namespaced to this channel, shared by the cluster. */
  kv: ScopedKv;
  log: Logger;
  paths: Paths;
  /** Library surface override (tests inject fakes here). */
  lib?: any;
  /** The dashboard chat's transcript, which only its adapter uses. */
  webChat?: Services['webChat'];
  /** The event bus, which tells the dashboard of new chat messages. */
  events?: EventBus;
  clock?: Clock;
  /** Reads the ids that People has on this platform. */
  identities?: () => Promise<string[]>;
}

export type PlatformFactory = (options: PlatformOptions) => Platform;

export interface PlatformSpec {
  /** Keys required in `channel.secrets`. */
  secrets: string[];
  /** Shape of `channel.group`. */
  group: RegExp | null;
  groupHint: string;
  /** Links by pairing a device (WhatsApp) instead of a token. */
  pairs: boolean;
}

export type Notification = z.output<typeof notifySchema>;

export type NotificationInput = z.input<typeof notifySchema>;

export type OutboundMessage = z.output<typeof internalNotifySchema> & {
  /** Several notices in one message. */
  digest?: boolean;
  /** The personal inbox digest. */
  inbox?: boolean;
};

export type OutboundInput = z.input<typeof internalNotifySchema>;

export interface DeliveryResult {
  /** The resource behind this delivery no longer needs a notification. */
  obsolete?: boolean;
  /** Something is left to deliver (keep the outbox entry). */
  pending: boolean;
  retryAt: number | null;
  sent: number;
}

export interface ChannelStats {
  received: number;
  droppedUnknown: number;
  requests: number;
  commands: number;
  approvals: number;
  links: number;
  sent: number;
  failed: number;
}

export interface ChannelRuntime {
  awaitingReview?: boolean;
  reviewHold?: { from: number; until: number };
  id: string;
  config: ChannelConfig;
  platform: Platform | null;
  /** The latest start, over or not, and whether the channel stopped since. */
  start: { over: Promise<void>; stopped: boolean };
  /** What forces a reconnect when it changes. */
  fingerprint: string;
  status: StatusInfo;
  stats: ChannelStats;
  /** Disconnected by an admin until `connect` (or a restart). */
  manualDown: boolean;
  /** Inbound events of one channel are handled in order. */
  chain: Promise<void>;
  /**
   * Messages for the orchestrator (downloads, transcription), in order too
   * but off `chain`, so an approval answer never waits behind a voice note.
   */
  forwards: Promise<void>;
  /** Private link verification can wait on the platform directory. */
  links: Promise<void>;
  /** Restarts since the channel last connected. */
  restarts: number;
  /** When the supervisor restarts a channel in error. */
  restartAt: number | null;
}

export interface ChannelView {
  id: string;
  platform: ChannelConfig['platform'];
  label: string;
  enabled: boolean;
  group: string | null;
  groupMessages?: ChannelConfig['groupMessages'];
  progress: boolean;
  commands: boolean;
  dm: boolean;
  status: string;
  detail: string | null;
  reason: StatusReason | null;
  /** Whether a device is linked; null for a token platform or when unknown. */
  linked: boolean | null;
  account: string | null;
  since: number | null;
  manualDown: boolean;
  capabilities: PlatformCapabilities | null;
  stats: ChannelStats | null;
}

export type Intervals = Record<keyof typeof DEFAULT_INTERVALS, number>;

export interface HubOptions {
  /** Override adapters (tests: memory fakes). */
  factories?: Partial<Record<PlatformName, PlatformFactory>>;
  /** Library surfaces handed to the adapters. */
  libs?: Partial<Record<PlatformName, unknown>>;
  intervals?: Partial<Intervals>;
  transcriber?: Transcriber;
}

export interface FormatRequest {
  kind: string;
  text: string;
  ref?: string | null;
  title?: string | null;
  /** Picks the header, as `replyTo` and `digest` do. */
  category?: string;
  replyTo?: Record<string, string>;
  digest?: boolean;
  /** The personal inbox digest. */
  inbox?: boolean;
}

export interface ReplyOptions {
  person?: Person;
  private?: boolean;
  visibility?: NotificationVisibility;
  kind?: string;
}

export interface FormatOptions {
  kind: string;
  /** Markdown written by an agent or by Vespiary. */
  text: string;
  /** Only answerable messages (approvals) carry a ref. */
  ref?: string | null;
  title?: string | null;
  at: number;
  timezone?: string;
  issueBase?: string | null;
  category?: string;
  replyTo?: Record<string, string>;
  digest?: boolean;
  inbox?: boolean;
}

export interface Command {
  /** Lower case, without the slash. */
  name: string;
  args: string[];
  /** Everything after the command name, whole (free text such as a description). */
  rest?: string;
}

export interface Lane {
  /** Queues `task` after every task queued before it; its error goes to the lane's handler. */
  run(task: () => Promise<unknown>): Promise<void>;
  /** Resolves once every task queued so far has settled. */
  idle(): Promise<void>;
}

export interface RateLimiter {
  take(key: string, perHour: number): boolean;
  release(key: string): void;
  nextSlotAt(key: string, perHour: number): number;
  used(key: string): number;
  size(): number;
}

export interface CommandContext {
  visibility: NotificationVisibility;
  services: Services;
  person: Person;
  platform: string;
  channelId: string;
  now: number;
}

export interface CommandSpec {
  usage: string;
  help: string;
  /** Roles that may run it, when it names no permission. */
  roles?: readonly string[];
  /** The permission it needs; wins over `roles`. */
  permission?: PersonAction;
  /**
   * What reading the reply needs. It decides who may run the command, too:
   * `permission` then only says what a list of actions from before groups
   * lacks.
   */
  replyPermission?: NotificationVisibility['requiredPermission'];
  run(ctx: CommandContext, args: string[], rest?: string): Promise<string>;
}

/** What the hub's collaborators (notifier, relay, router, progress) work with. */
export interface HubDeps {
  services: Services;
  hub: Hub;
  clock: Clock;
  log: Logger;
}

/** What the router needs on top of the hub's collaborators. */
export interface RouterDeps extends HubDeps {
  transcriber: Transcriber;
  paths: Paths;
}

/** One inbound chat message as the router handles it. */
export interface Inbound {
  person?: Person;
  runtime: ChannelRuntime;
  message: PlatformMessage;
}

export interface Router {
  /** Handles a platform message; returns the work left for the orchestrator lane, if any. */
  handleMessage(
    runtime: ChannelRuntime,
    raw: unknown
  ): Promise<(() => Promise<void>) | undefined>;
  /** Handles a platform reaction. */
  handleReaction(runtime: ChannelRuntime, raw: unknown): Promise<void>;
}

/** What the messaging routes work with. */
export interface MessagingRouteContext {
  services: Services;
  clock: Clock;
  paths: Paths;
  /** The running hub; throws E_UNAVAILABLE on a node that does not lead. */
  hub(): Hub;
  /** The running hub, or null on a node that does not lead. */
  currentHub(): Hub | null;
}

/** A channel as the API shows it on a node that does not run it. */
export interface ReportedChannelView extends Omit<ChannelView, 'stats'> {
  stats: null;
  reportedBy?: string | null;
}
