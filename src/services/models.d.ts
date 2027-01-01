import type { NODE_CAPABILITIES, PLATFORMS } from '#config/constants.mjs';
import type { ObservedWindow } from '#providers/types.d.ts';

import type { IdentityName } from './chat-models.d.ts';
import type {
  AUTH_KINDS,
  CHAT_KINDS,
  FAILURE_KINDS,
  JOB_STATES,
  PERMISSIONS,
  PERSON_ACTIONS,
  PERSON_ROLES,
  QUEUE_MOVES,
} from './constants.mjs';
import type { Membership } from './group-models.d.ts';

export type * from './group-models.d.ts';
export type { IdentityName };
export type * from './token-models.d.ts';
export type { UsageGroup, UsageQuery, UsageTotals } from './usage-models.d.ts';

export type FailureKind = (typeof FAILURE_KINDS)[number];
export type JobState = (typeof JOB_STATES)[number];
export type QueueMove = (typeof QUEUE_MOVES)[number];
export type NodeCapability = (typeof NODE_CAPABILITIES)[number];

export interface Job {
  retryPlan?: { note: string; at?: number };
  relations?: JobLink[];
  children?: JobLink[];
  followUps?: JobLink[];
  relatedJobs?: JobLink[];
  waitingForSubJobs?: boolean;
  /** What somebody else must answer before the job may run. */
  waits?: import('./queue/types.d.ts').JobWait[];
  aggregate?: {
    total: number;
    succeeded: number;
    failed: number;
    done: number;
  };
  links?: import('./issues/types.d.ts').JobLinks;
  autopilot?: import('./review/autopilot.mjs').Autopilot;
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
  requesterPersonId?: string;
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
  memoryPeak?: number;
  failureKind?: FailureKind;
  metadata: Record<string, any>;
  /**
   * Why the job's branch was not saved or pushed (it may still have
   * succeeded), or null.
   */
  pushError: string | null;
  pushSkipped: 'project-disabled' | null;
  /** The 1-based place among queued jobs (queue listings only). */
  position?: number;
  /** The commit that counts if the Git host lacks a review's target (the
   * leased copy only). */
  standIn?: string;
}

export type LeasedJob = Job & {
  leaseToken: string;
  leaseTtlMs?: number;
  memoryEstimate?: number;
  memoryCeiling?: number;
};

export interface JobQuery {
  offset?: number;
  state?: JobState | JobState[];
  project?: string;
  /** Only jobs of these projects, by id: what a person may read. */
  projectIds?: readonly string[] | null;
  /** Only these jobs. */
  ids?: readonly string[];
  relation?: string;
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

export type * from './queue/types.d.ts';

export interface Project {
  revision: number;
  id: string;
  version: string;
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
export type Permission = (typeof PERMISSIONS)[number];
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
  /**
   * As versions before groups read them. They say less than `groups` when
   * roles cannot say it.
   */
  roles: PersonRole[];
  aliases: string[];
  description: string;
  /**
   * Their own actions, projects and chats as versions before groups read
   * them, null for what the roles give. Only the chats count for somebody in
   * groups.
   */
  permissions: PersonPermissions | null;
  /** What they may do, and where. None: nothing at all, not even reading. */
  groups: Membership[];
  identities: Identities;
  /** The names behind identities, by `platform:id`. */
  identityNames: Record<string, IdentityName>;
  /**
   * The identities, by `platform:id`, whose own account sent a link code. Only
   * those may approve from chat.
   */
  provenIdentities: string[];
  preferDm: boolean;
  createdAt: number;
}

export interface Approval {
  id: string;
  ref: string;
  kind: string;
  summary: string;
  detail: Record<string, unknown>;
  requestedBy: string;
  requesterPersonId?: string;
  deciderPersonId?: string;
  sessionId: string | null;
  jobId: string | null;
  state: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
  decidedBy: string | null;
  decidedVia: string | null;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  /** A person closed it without answering. */
  dismissed?: boolean;
  /** Vespiary worded the request itself. */
  serverFiled: boolean;
  /**
   * How the answer was given, and by which person. None for one that an older
   * version recorded.
   */
  answered?: {
    how: import('#access/answers.mjs').Way;
    person?: string;
  };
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

/** Why a run has no account now, and until when if waiting ends it. */
export interface AccountHold {
  reason: string;
  until?: number;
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

/** A provider whose Automatic accounts are all on a usage-limit cooldown. */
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
  accountFailover?: boolean;
  availableOnly?: boolean;
  preferSubscription?: boolean;
  /** An account the run must use. */
  pinned?: string | null;
  /** An account to keep while it is a candidate (a session to resume lives in its home). */
  prefer?: string | null;
  cooldownMs?: number;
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

export interface AuditEntry {
  actorPersonId?: string;
  /** The API token it was done with. */
  tokenId?: string;
  id: string;
  at: number;
  actor: string;
  via: string;
  action: string;
  target: string | null;
  data: Record<string, unknown>;
}

export type {
  HumanRequest,
  Reply,
  RequestPoster,
  UndeliveredReply,
} from './request-types.d.ts';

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

export type JobLink = Pick<
  Job,
  | 'id'
  | 'title'
  | 'kind'
  | 'provider'
  | 'model'
  | 'state'
  | 'createdBy'
  | 'createdAt'
  | 'finishedAt'
  | 'startedAt'
  | 'branch'
> & {
  detached: boolean;
  baseRef: string | null;
  at: number;
  type: string;
  reason: string;
  actor: string;
  relatedId: string;
  jobId: string;
  round?: number;
  reviewTarget?: string;
  originalTitle?: string;
  findingKey?: string;
  verdict?: string;
  resultSummary?: string | null;
};
/** Who did something, as events and audit entries record it. */
export interface Actor {
  authorizeIssueDelivery?: boolean;
  issueRequestId?: string;
  referenceScope?: readonly string[] | null;
  agentOnly?: boolean;
  /** Who asks: a person, or the token that does. */
  principal?: string;
  personId?: string | null;
  tokenId?: string;
  /**
   * The person a program asked for, or everyone who wrote a task's text. They
   * get no private notes for it.
   */
  askedFor?: string | string[];
  /** Nobody asked for the work being queued. Only Vespiary sets it. */
  selfStarted?: boolean;
  /** The job whose own agent asks: refused once that job no longer runs. */
  worker?: string;
  by: string;
}

/** Whether a caller may queue again a job held for a remote runner's approval: its approval, or an admin. */
export interface ReleaseOptions {
  startFresh?: boolean;
  accountId?: string | null;
  accountFailover?: boolean;
  release?: boolean;
}
