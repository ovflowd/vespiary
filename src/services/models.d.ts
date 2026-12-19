import type { NODE_CAPABILITIES, PLATFORMS } from '#config/constants.mjs';
import type { ObservedWindow } from '#providers/types.d.ts';

import type {
  AUTH_KINDS,
  CHAT_KINDS,
  JOB_STATES,
  PERSON_ACTIONS,
  PERSON_ROLES,
  QUEUE_MOVES,
  TOKEN_ROLES,
  USAGE_GROUPS,
} from './constants.mjs';

export type JobState = (typeof JOB_STATES)[number];
export type QueueMove = (typeof QUEUE_MOVES)[number];
export type NodeCapability = (typeof NODE_CAPABILITIES)[number];

export interface Job {
  id: string;
  projectId: string;
  title: string;
  prompt: string;
  kind: 'agent' | 'review';
  parentId: string | null;
  provider: string;
  model: string | null;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  accountId: string | null;
  mode: 'rw' | 'ro';
  baseRef: string | null;
  branch: string | null;
  labels: string[];
  nodeAffinity: string | null;
  priority: number;
  rank: number;
  state: JobState;
  attempts: number;
  maxAttempts: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  availableAt: number | null;
  leaseNode: string | null;
  leaseExpiresAt: number | null;
  exitCode: number | null;
  error: string | null;
  resultSummary: string | null;
  pid: number | null;
  metadata: Record<string, any>;
  /**
   * Why the job's branch was not saved or pushed (it may still have
   * succeeded), or null.
   */
  pushError: string | null;
  pushSkipped: 'project-disabled' | null;
  /** The 1-based place among queued jobs (queue listings only). */
  position?: number;
}

export type LeasedJob = Job & { leaseToken: string };

export interface JobQuery {
  offset?: number;
  state?: JobState | JobState[];
  project?: string;
  /** Only jobs of these projects, by id: what a person may read. */
  projectIds?: readonly string[] | null;
  /** Only these jobs. */
  ids?: readonly string[];
  parentId?: string;
  createdBy?: string;
  /** Text the title, prompt, id or branch contains, ignoring case. */
  q?: string;
  before?: string;
  after?: string;
  limit?: number;
}

/** A page of jobs: how many match the filters, and how many are newer. */
export interface JobPage {
  jobs: Job[];
  total: number;
  offset: number;
}

export interface LeaseRequest {
  nodeId: string;
  capacity?: number | null;
  /** GPU jobs at once; unset means no limit. */
  gpuCapacity?: number | null;
  labels?: string[];
  projects?: string[];
  signedOut?: string[];
  unavailable?: Record<string, string>;
  /**
   * Most jobs of a provider the node runs at once, such as one per GPU for a
   * local model; a provider at its limit is skipped, not the whole node.
   */
  providerLimits?: Record<string, number>;
  /** Repeating a request whose response was lost returns the job it leased. */
  requestId?: string;
  /**
   * Set for a satellite, which holds no secrets: jobs of file projects, whose
   * snapshots need the remote's credentials, stay for nodes with the store.
   */
  noFileProjects?: boolean;
}

export interface JobFailure {
  modelRejected?: boolean;
  error: string;
  retryable?: boolean;
  exitCode?: number | null;
  /**
   * Its account hit a usage limit: requeued from `availableAt` without using
   * up an attempt.
   */
  usageLimited?: { availableAt: number };
}

export interface JobResult {
  exitCode?: number | null;
  resultSummary?: string | null;
  /** The job's result.md. */
  resultText?: string | null;
  metadata?: Record<string, unknown>;
}

export type FailureOutcome = 'requeued' | 'parked' | 'failed';

export interface Project {
  id: string;
  name: string;
  /** `sftp`, `scp` and `smb` are file projects, pulled into a snapshot. */
  sourceKind: 'git' | 'path' | 'sftp' | 'scp' | 'smb';
  /** A git URL, a local folder, or a file project's folder on its remote. */
  source: string;
  defaultBranch: string | null;
  setupCommand: string | null;
  reviewInstall?: boolean;
  pushBranches: boolean;
  labels: string[];
  providerOverrides: Record<string, unknown>;
  /** A file project's remote. */
  remoteId: string | null;
  /** A file project's sync limits and excludes; defaults when empty. */
  sync: {
    maxAgeMin?: number;
    maxBytes?: number;
    maxFiles?: number;
    timeoutSec?: number;
    exclude?: string[];
  };
  createdAt: number;
}

export type Platform = (typeof PLATFORMS)[number];
export type PersonRole = (typeof PERSON_ROLES)[number];
export type Identities = Partial<Record<Platform, string[]>>;

export type PersonAction = (typeof PERSON_ACTIONS)[number];
export type ChatKind = (typeof CHAT_KINDS)[number];

/** A person's own permissions; `null` scopes mean everywhere. */
export interface PersonPermissions {
  actions: PersonAction[];
  projects: string[] | null;
  chats: ChatKind[];
  channels: string[] | null;
}

/** Where an action happens; unset keys are not checked. */
export interface PermissionScope {
  chatKind?: ChatKind;
  channelId?: string;
  project?: { id: string; name: string } | null;
}

export interface Person {
  id: string;
  name: string;
  roles: PersonRole[];
  aliases: string[];
  description: string;
  /** The person's own permissions, or null for what their roles give. */
  permissions: PersonPermissions | null;
  identities: Identities;
  /** The names behind identities, by `platform:id`. */
  identityNames: Record<string, IdentityName>;
  preferDm: boolean;
  createdAt: number;
}

/** What a chat platform calls one of a person's identities. */
export interface IdentityName {
  displayName: string | null;
  username: string | null;
  /** When it was last learned. */
  at: number;
}

export interface Approval {
  id: string;
  ref: string;
  kind: string;
  summary: string;
  detail: Record<string, unknown>;
  requestedBy: string;
  sessionId: string | null;
  jobId: string | null;
  state: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
  decidedBy: string | null;
  decidedVia: string | null;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
}

export type AuthKind = (typeof AUTH_KINDS)[number];

export interface Account {
  id: string;
  provider: string;
  label: string;
  authKind: AuthKind;
  secret: { set: boolean; fingerprint?: string };
  enabled: boolean;
  weight: number;
  limits: Record<string, unknown>;
  createdAt: number;
  lastUsedAt: number | null;
  lastError: string | null;
  lastErrorClass: AccountFailure | null;
  lastErrorAt: number | null;
  lastVerifiedAt: number | null;
  /** Ruled out until then: a usage limit that resets at that time. */
  cooldownUntil: number | null;
}

/**
 * The usage windows last seen for an account, or for a provider's runs with
 * no account (`accountId` null: the CLI's own login on the node).
 */
export interface UsageWindowsRecord {
  provider: string;
  accountId: string | null;
  windows: ObservedWindow[];
}

/** A provider whose automatic accounts are all on a usage-limit cooldown. */
export interface ExhaustedProvider {
  provider: string;
  /** When the first of its accounts comes back. */
  until: number;
}

export type AccountFailure = 'auth' | 'limit' | 'network' | 'cli' | 'other';

export interface AccountTestResult {
  ok: boolean;
  detail?: string;
  status?: number;
  code?: string;
  failure?: AccountFailure;
}

export type { AccountTester } from '#providers/types.d.ts';

export interface PickOptions {
  /** Draw uniform values in [0, 1) for reproducible selection. */
  random?: () => number;
  /** Prevent falling through to the node login when a configured pool is unavailable. */
  forLaunch?: boolean;
  /** An account the run must use. */
  pinned?: string | null;
  /** An account to keep while it is a candidate (a session to resume lives in its home). */
  prefer?: string | null;
  cooldownMs?: number;
}

export type TokenRole = (typeof TOKEN_ROLES)[number];

export interface ApiToken {
  /** Included when listing tokens scoped to an existing job. */
  job?: Pick<Job, 'id' | 'title' | 'state'>;
  id: string;
  label: string;
  role: TokenRole;
  /** For example `job:<id>` for per-job agent tokens. */
  scope: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revoked: boolean;
}

export interface SecretMeta {
  id: string;
  /** `secret:<id>`. */
  ref: string;
  kind: string;
  label: string;
  set: true;
  /** The first 8 hex characters of the keyed fingerprint of the plaintext. */
  fingerprint: string;
  createdAt: number;
  updatedAt: number;
}

export interface NodeInfo {
  id: string;
  name: string;
  address: string | null;
  role: 'standalone' | 'member' | 'satellite';
  labels: string[];
  capacity: number | null;
  draining: boolean;
  /** What the node does; no `agents` means it never leases jobs. */
  capabilities: NodeCapability[];
  /** `process.platform` as the node reported it, or null before it did. */
  platform: string | null;
  /** What its platform can serve, so clients offer only those. */
  supported: NodeCapability[];
  version: string;
  startedAt: number;
  lastSeenAt: number;
  stats: Record<string, unknown>;
}

export interface Lease {
  name: string;
  holder: string;
  epoch: number;
  expiresAt: number;
}

export interface Sample {
  id: string;
  subjectKind: 'node' | 'job' | 'orchestrator';
  subjectId: string;
  nodeId: string;
  at: number;
  cpuPct: number | null;
  rssBytes: number | null;
  diskBytes: number | null;
  data: Record<string, unknown>;
}

export type UsageGroup = (typeof USAGE_GROUPS)[number];

export interface UsageTotals {
  key: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number;
  records: number;
}

export interface UsageQuery {
  since?: number;
  until?: number;
  jobId?: string;
  /** Only the usage of jobs of these projects, by id: what a person may read. */
  projectIds?: readonly string[] | null;
}

export interface AuditEntry {
  id: string;
  at: number;
  actor: string;
  via: string;
  action: string;
  target: string | null;
  data: Record<string, unknown>;
}

export interface Reply {
  id: string;
  requestId: string;
  text: string;
  by: string;
  at: number;
  deliveredAt: number | null;
}

/** A reply with the routing fields of its request, for delivery back to a chat. */
export interface UndeliveredReply extends Reply {
  source: HumanRequest['source'];
  channelId: string | null;
  chatKind: string | null;
  chatId: string | null;
  personId: string | null;
}

export interface HumanRequest {
  parentRequestId: string | null;
  revision?: number;
  id: string;
  title: string;
  text: string;
  source: 'mcp' | 'chat' | 'web' | 'cli';
  channelId: string | null;
  chatKind: string | null;
  chatId: string | null;
  personId: string | null;
  fromLabel: string;
  sessionId: string | null;
  accountRef: string | null;
  status: 'open' | 'closed';
  priority: number;
  /** How many of its replies the poster has read. */
  repliesSeen: number;
  createdAt: number;
  updatedAt: number;
  /** When it was last closed, and by whom; null while open. */
  closedAt: number | null;
  closedBy: string | null;
  replies?: Reply[];
}

/** Who posted requests: any of an MCP session, an agent account or a person. */
export interface RequestPoster {
  sessionId?: string;
  accountRef?: string;
  personId?: string;
  status?: 'open' | 'closed';
  limit?: number;
}

export interface Board {
  text: string;
  updatedAt: number | null;
  updatedBy: string | null;
}

/** One orchestrator's own part of the board. */
export interface BoardSection {
  /** The orchestrator that wrote it. */
  id: string;
  text: string;
  /** When it last wrote it; null for a section written before this was kept. */
  updatedAt: number | null;
}
