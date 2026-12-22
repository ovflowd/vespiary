import type { FileHandle } from 'node:fs/promises';

import type { Logger } from 'pino';

import type { Settings, SettingsSection } from '#config/types.d.ts';
import type { EventBus } from '#core/events.mjs';
import type { Clock, Paths, Secrets, VespiaryEvent } from '#core/types.d.ts';
import type {
  SqlValue,
  Store,
  StoreFileHealth,
  TxOptions,
} from '#store/types.d.ts';

import type { createAccountsService } from './accounts.mjs';
import type { createApprovalsService } from './approvals.mjs';
import type { createAuditService } from './audit.mjs';
import type { createBackupService } from './backup.mjs';
import type { createBoardService } from './board.mjs';
import type { createEventsLogService } from './events-log.mjs';
import type { createFileRemotesService } from './file-remotes.mjs';
import type { createGitService } from './git.mjs';
import type { createIntegrationCacheService } from './integration-cache.mjs';
import type { createJobsService } from './jobs.mjs';
import type { createLeasesService } from './leases.mjs';
import type { LogCategory, LogLevelName } from './log-levels.mjs';
import type { createLogsService } from './logs.mjs';
import type {
  AccountTester,
  Identities,
  PersonPermissions,
  PersonRole,
} from './models.d.ts';
import type { createNodesService } from './nodes.mjs';
import type { withAccessFeed } from './people-access.mjs';
import type { createProjectsService } from './projects.mjs';
import type { createQueueService } from './queue.mjs';
import type { createRequestsService } from './requests.mjs';
import type { ReviewServices } from './review/types.d.ts';
import type { createRunnersService } from './runners.mjs';
import type { createSamplesService } from './samples.mjs';
import type { createSecretsService } from './secrets.mjs';
import type { createSourceWritesService } from './source-writes.mjs';
import type { createTokensService } from './tokens.mjs';
import type { createTunnelSessions } from './tunnel-sessions.mjs';
import type { createUsageWindowsService } from './usage-windows.mjs';
import type { createUsageService } from './usage.mjs';
import type { createWebChatService } from './web-chat.mjs';
import type { createWebSessionsService } from './web-sessions.mjs';

export type * from './chat-models.d.ts';
export type * from './models.d.ts';
export type { ApprovalsDeps } from './decision-types.d.ts';

export interface ApprovalDecision {
  reviewChoice?: 'land' | 'another' | 'three' | 'sweep';
  option?: string;
  note?: string;
  /** Only the REST guard can attest to an interactive confirmation. */
  passkeyConfirmed?: boolean;
  principal?: string;
  approve: boolean;
  by: string;
  via: string;
  roles: string[];
  /** The decider's own permissions, when they have any. */
  permissions?: PersonPermissions | null;
}

/** Module-level operations `(deps, ...args)` with their deps bound. */
export type BoundOperations<O> = {
  [K in keyof O]: O[K] extends (deps: any, ...args: infer A) => infer R
    ? (...args: A) => R
    : never;
};

/** A condition of a WHERE clause and its parameters; falsy entries do not apply. */
export type SqlCondition =
  | readonly [string, ...SqlValue[]]
  | false
  | null
  | undefined
  | ''
  | 0;

export interface KvEntry {
  namespace: string;
  key: string;
  /** A JSON-serializable value. */
  value: unknown;
  /** Seal the value with the master key, bound to namespace and key. */
  encrypt?: boolean;
}

export interface Subject {
  kind: string;
  id: string;
}

export interface Transactor {
  /** Runs `fn` in one store transaction; events appended inside go out on the bus only after commit. */
  run<T>(fn: () => Promise<T>, options?: TxOptions): Promise<T>;
  /** Inside `run` the row is written just before COMMIT, so the event has its id only after `run` resolves. */
  append(
    type: string,
    subject: Subject | null,
    data?: Record<string, unknown>
  ): Promise<VespiaryEvent>;
  /**
   * Runs `fn` after the surrounding transaction commits and before its events go out (at once outside a
   * transaction), so in-memory state such as caches is current for every listener.
   */
  onCommit(fn: () => void): void;
}

export interface TransactorDeps {
  store: Store;
  events: EventBus;
  nodeId: string;
  clock: Clock;
}

export interface ServiceDeps extends TransactorDeps {
  log: Logger;
  secrets: Secrets;
  tx: Transactor;
}

export interface QueueOptions {
  /** How long a lease lasts without a heartbeat (default 60 s). */
  leaseTtlMs?: number;
  /** The delay before a retryable failure is picked up again. */
  backoffMs?: (attempt: number) => number;
}

export interface CreateServicesOptions extends TransactorDeps {
  log: Logger;
  secrets: Secrets;
  paths: Paths;
  issueProvider?: import('./issues/types.d.ts').IssueProviderFactory;
  queue?: QueueOptions;
  approvals?: { pollMs?: number };
}

export type AccountsService = ReturnType<typeof createAccountsService>;
export type ApprovalsService = ReturnType<typeof createApprovalsService>;
export type AuditService = ReturnType<typeof createAuditService>;
export type BackupService = ReturnType<typeof createBackupService>;
export type BoardService = ReturnType<typeof createBoardService>;
export type EventsLogService = ReturnType<typeof createEventsLogService>;
export type JobsService = ReturnType<typeof createJobsService>;
export type KvService = ReturnType<typeof import('./kv.mjs').createKvService>;
export type LogsService = ReturnType<typeof createLogsService>;
export type LeasesService = ReturnType<typeof createLeasesService>;
export type NodesService = ReturnType<typeof createNodesService>;
export type PeopleService = ReturnType<typeof withAccessFeed>;
export type ProjectsService = ReturnType<typeof createProjectsService>;
export type GitService = ReturnType<typeof createGitService>;
export type QueueService = ReturnType<typeof createQueueService>;
export type RequestsService = ReturnType<typeof createRequestsService>;
export type SamplesService = ReturnType<typeof createSamplesService>;
export type RunnersService = ReturnType<typeof createRunnersService>;

export interface RunnersDeps extends ServiceDeps {
  secretsService: SecretsService;
  queue: QueueService;
  approvals: ApprovalsService;
}
export type SecretsService = ReturnType<typeof createSecretsService>;
export type FileRemotesService = ReturnType<typeof createFileRemotesService>;
export type SourceWritesService = ReturnType<typeof createSourceWritesService>;
export type IntegrationCacheService = ReturnType<
  typeof createIntegrationCacheService
>;
export type WebChatService = ReturnType<typeof createWebChatService>;

export interface FileRemotesDeps extends ServiceDeps {
  secretsService: SecretsService;
}
export type TokensService = ReturnType<typeof createTokensService>;
export type UsageService = ReturnType<typeof createUsageService>;
export type UsageWindowsService = ReturnType<typeof createUsageWindowsService>;
export type WebSessionsService = ReturnType<typeof createWebSessionsService>;

export interface WebSession {
  idHash: string;
  credentialId: string | null;
  userLabel: string | null;
  /** The person whose passkey started the session. */
  personId: string | null;
  personName: string | null;
  /** That person's roles and own permissions, which decide what it may do. */
  personRoles: PersonRole[];
  personPermissions: PersonPermissions | null;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  ip: string | null;
  userAgent: string | null;
}

export interface WebAuthnCredential {
  /** The base64url credential id. */
  id: string;
  userLabel: string;
  /**
   * Whose passkey it is; null only for one a cluster member on an older
   * version stored, until the next start gives it the owner.
   */
  personId: string | null;
  personName: string | null;
  publicKey: Buffer;
  counter: number;
  transports: string[];
  aaguid: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface SetupState {
  completed: boolean;
  codeActive: boolean;
  codeExpiresAt: number | null;
}

/** An open invite to register a passkey, as `listInvites` shows it. */
export interface Invite {
  /** A prefix of the code's digest, which withdraws it. */
  idHash: string;
  /** The passkey name it suggests; may be empty. */
  label: string;
  expiresAt: number;
  /**
   * Whose passkey it adds; null only for one a cluster member on an older
   * version stored, until the next start gives it the owner.
   */
  person: { id: string; name: string } | null;
}

/** What the operations on people's passkeys and invites need. */
export interface WebPeopleDeps extends ServiceDeps {
  people: PeopleService;
}

/**
 * Who a passkey or an invite is for: a person's id, name or alias, or a new
 * person to add.
 */
export type PersonTarget =
  | string
  | {
      name: string;
      roles?: PersonRole[];
      identities?: Identities;
    };

export interface Services extends ReviewServices {
  ci: ReturnType<typeof import('./ci.mjs').createCiService>;
  jobComments: ReturnType<
    typeof import('./issues/job-comments.mjs').createJobComments
  >;
  issues: ReturnType<typeof import('./issues/index.mjs').createIssuesService>;
  memories: ReturnType<typeof import('./memories.mjs').createMemoriesService>;
  terms: ReturnType<typeof import('./terms.mjs').createTermsService>;
  settings: SettingsService;
  secrets: SecretsService;
  accounts: AccountsService;
  projects: ProjectsService;
  git: GitService;
  queue: QueueService;
  jobs: JobsService;
  requests: RequestsService;
  board: BoardService;
  people: PeopleService;
  approvals: ApprovalsService;
  runners: RunnersService;
  fileRemotes: FileRemotesService;
  sourceWrites: SourceWritesService;
  integrationCache: IntegrationCacheService;
  webChat: WebChatService;
  usage: UsageService;
  usageWindows: UsageWindowsService;
  samples: SamplesService;
  nodes: NodesService;
  tunnelSessions: ReturnType<typeof createTunnelSessions>;
  tokens: TokensService;
  audit: AuditService;
  eventsLog: EventsLogService;
  logs: LogsService;
  webSessions: WebSessionsService;
  kv: KvService;
  withNotificationLock: ReturnType<
    typeof import('./notification-lock.mjs').createNotificationLock
  >;
  leases: LeasesService;
  health: {
    ping(): Promise<void>;
    /** Which of a SQLite store's files the daemon holds unlocked or deleted; null where it cannot tell. */
    files(): Promise<StoreFileHealth | null>;
  };
  backup: BackupService;
}

/** A copy of the store, deleted from disk and open for reading. */
export interface StoreBackup {
  /** The copy; whoever reads it closes it. */
  handle: FileHandle;
  size: number;
  sha256: string;
}

export interface SettingsEntry {
  section: SettingsSection;
  value: any;
  /** 0 means never written (defaults). */
  version: number;
  updatedAt: number | null;
  updatedBy: string | null;
  /** Set when a newer version stored it: `value` holds the defaults. */
  unreadable?: true;
}

/** Cross-slice validation hook, e.g. providers refusing a role they cannot fill. Return a message (or throw) to reject. */
export type SettingsValidator = (
  section: SettingsSection,
  value: any,
  all: Settings,
  previous: Settings
) => string | void | Promise<string | void>;

export interface SettingsWriteOptions {
  by?: string | null;
  /** Optimistic concurrency: `E_CONFLICT` when the section's version differs. */
  expectedVersion?: number | null;
  /** Swap the whole section instead of merging. */
  replace?: boolean;
}

export interface SettingsService {
  get<S extends SettingsSection>(section: S): Promise<Settings[S]>;
  getAll(): Promise<Settings>;
  entry(section: string): Promise<SettingsEntry>;
  entries(): Promise<SettingsEntry[]>;
  update(
    section: string,
    patch: unknown,
    options?: SettingsWriteOptions
  ): Promise<SettingsEntry>;
  updateMany(
    patches: Record<string, unknown>,
    options?: Omit<SettingsWriteOptions, 'expectedVersion'> & {
      versions?: Record<string, number | null | undefined>;
    }
  ): Promise<SettingsEntry[]>;
  isWritten(section: string): Promise<boolean>;
  registerValidator(validator: SettingsValidator): () => void;
  defaults(): Settings;
  invalidate(): void;
}

export interface SettingsDeps extends ServiceDeps {
  secretsService: SecretsService;
  cache: Map<SettingsSection, SettingsEntry>;
  validators: Set<SettingsValidator>;
  /** Unreadable sections already in the log. */
  warned: Set<SettingsSection>;
}

export interface AccountsDeps extends ServiceDeps {
  paths: Paths;
  secretsService: SecretsService;
  testers: Map<string, AccountTester>;
}

export type { RequestDeps } from './request-types.d.ts';

export interface JobsDeps extends ServiceDeps {
  paths: Paths;
  projects: ProjectsService;
}

export interface QueueDeps extends ServiceDeps {
  paths: Paths;
  issues: Services['issues'];
  people: PeopleService;
  approvals: ApprovalsService;
  accounts: AccountsService;
  settings: SettingsService;
  projects: ProjectsService;
  leaseTtlMs: number;
  backoffMs: (attempt: number) => number;
}

/** Where a page of the log continues: after this entry. */
export interface LogCursor {
  at: number;
  source: 'event' | 'audit';
  id: string;
}

/** What `logs.list` filters by. */
export interface LogQuery {
  limit?: number;
  /** The `next` cursor of the page before. */
  before?: string;
  categories?: LogCategory[];
  /** The lowest severity shown, one of `LOG_LEVELS`. */
  minLevel?: number;
  nodeId?: string;
  subject?: Subject;
  projectId?: string;
  /** Text the type, actor or data contains. */
  q?: string;
  since?: number;
  until?: number;
  /** Merge in the audit log, which only admins read. */
  includeAudit?: boolean;
  /** Event types left out, as those only admins read. */
  excludeTypes?: readonly string[];
}

/** One line of the log: an event, or an audit entry. */
export interface LogEntry {
  /** `e<id>` for an event, `a<id>` for an audit entry. */
  id: string;
  source: 'event' | 'audit';
  sourceId: string;
  at: number;
  /** The event type, or the audit action. */
  type: string;
  category: LogCategory;
  level: LogLevelName;
  severity: number;
  /** The node that wrote an event; null for an audit entry. */
  nodeId: string | null;
  /** What it is about; an audit entry's target is a `target`. */
  subject: Subject | null;
  /** Who made an audited change, and through what. */
  actor: { name: string; via: string; personId?: string } | null;
  data: Record<string, unknown>;
}
