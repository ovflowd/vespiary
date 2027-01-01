import type { Logger } from 'pino';

import type { Settings, SettingsSection } from '#config/types.d.ts';
import type { EventBus } from '#core/events.mjs';
import type { Clock, Paths, Secrets, VespiaryEvent } from '#core/types.d.ts';
import type {
  CacheStats,
  Row,
  SqlValue,
  Store,
  StoreFileHealth,
  TxOptions,
} from '#store/types.d.ts';

import type { createAccountsService } from './accounts.mjs';
import type { createApprovalsService } from './approvals.mjs';
import type { createAuditService } from './audit.mjs';
import type { BackupService } from './backup-types.d.ts';
import type { createBoardService } from './board.mjs';
import type { ApprovalsDeps } from './decision-types.d.ts';
import type { createEventsLogService } from './events-log.mjs';
import type { createFileRemotesService } from './file-remotes.mjs';
import type { MachineServices } from './forward-types.d.ts';
import type { createGitService } from './git.mjs';
import type { createIntegrationCacheService } from './integration-cache.mjs';
import type { createJobsService } from './jobs.mjs';
import type { createLeasesService } from './leases.mjs';
import type { LogCategory, LogLevelName } from './log-levels.mjs';
import type { createLogsService } from './logs/index.mjs';
import type {
  AccountTester,
  Identities,
  PersonPermissions,
  PersonRole,
} from './models.d.ts';
import type { NodeCopiesService } from './node-copy-types.d.ts';
import type { hookReader, offerReader } from './queue/node-holds.mjs';

export type * from './node-copy-types.d.ts';
import type { createNodesService } from './nodes.mjs';
import type { withAccessFeed } from './people-access.mjs';
import type { createProjectsService } from './projects.mjs';
import type { createPushDevices } from './push-devices.mjs';
import type { createQueueService } from './queue.mjs';
import type { createRequestsService } from './requests.mjs';
import type { ReviewServices } from './review/types.d.ts';
import type { createRunnersService } from './runners.mjs';
import type { createSamplesService } from './samples.mjs';
import type { createSecretsService } from './secrets.mjs';
import type {
  SettingsEntry,
  SettingsService,
  SettingsValidator,
} from './settings-types.d.ts';
import type { createSourceWritesService } from './source-writes.mjs';
import type { createTasksService } from './tasks/index.mjs';
import type { createTokenConversionService } from './token-conversion.mjs';
import type { TokenGuardService } from './token-models.d.ts';
import type { createTokensService } from './tokens.mjs';
import type { createTunnelSessions } from './tunnel-sessions.mjs';
import type { createUsageWindowsService } from './usage-windows.mjs';
import type { createUsageService } from './usage.mjs';
import type { createWebChatService } from './web-chat.mjs';
import type { createWebSessionsService } from './web-sessions.mjs';

export type * from './chat-models.d.ts';
export type * from './forward-types.d.ts';
export type * from './models.d.ts';
export type * from './settings-types.d.ts';
export type { ApprovalDecision, ApprovalsDeps } from './decision-types.d.ts';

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
  /** Runs a statement that takes a lock everybody needs just before COMMIT (at once outside a transaction and in a SERIALIZABLE one). */
  last(statement: () => Promise<unknown>): Promise<void>;
  /**
   * Runs `fn` after the surrounding transaction commits and before its events go out (at once outside a
   * transaction), so in-memory state such as caches is current for every listener.
   */
  onCommit(fn: () => void): void;
  /** Tells open dashboards to read an area of data again, once the surrounding transaction commits. */
  changed(area: string): Promise<void>;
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
  /** How long a lease lasts without a heartbeat (default 5 min). */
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
export type { BackupService };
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
export type WebChatService = ReturnType<typeof createWebChatService>;

export interface FileRemotesDeps extends ServiceDeps {
  secretsService: SecretsService;
}
export type TokensService = ReturnType<typeof createTokensService>;
export type TokenConversionService = ReturnType<
  typeof createTokenConversionService
>;
export type UsageService = ReturnType<typeof createUsageService>;
export type WebSessionsService = ReturnType<typeof createWebSessionsService>;

export interface WebSession {
  idHash: string;
  credentialId: string | null;
  /** The passkey that last confirmed in it: at first the one signed in with. */
  confirmedWith: string | null;
  userLabel: string | null;
  /** The person whose passkey started the session. */
  personId: string | null;
  personName: string | null;
  /** That person's rights, which decide what it may do. */
  personRoles: PersonRole[];
  personPermissions: PersonPermissions | null;
  personGroups: Person['groups'];
  createdAt: number;
  /** As the window was when last confirmed; null for an older session. */
  confirmedUntil: number | null;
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

export interface Services extends ReviewServices, MachineServices {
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
  groups: ReturnType<typeof import('./groups.mjs').createGroupsService>;
  approvals: ApprovalsService;
  runners: RunnersService;
  fileRemotes: FileRemotesService;
  sourceWrites: SourceWritesService;
  integrationCache: ReturnType<typeof createIntegrationCacheService>;
  webChat: WebChatService;
  privateText: ReturnType<
    typeof import('./private-history.mjs').createPrivateChatService
  >;
  usage: UsageService;
  tasks: ReturnType<typeof createTasksService>;
  usageWindows: ReturnType<typeof createUsageWindowsService>;
  samples: SamplesService;
  checkHistory: ReturnType<
    typeof import('./check-history.mjs').createCheckHistoryService
  > &
    BoundOperations<{
      overview: typeof import('./check-overview.mjs').overview;
      explain: typeof import('./check-overview.mjs').explain;
    }>;
  nodes: NodesService;
  nodeCopies: NodeCopiesService;
  tunnelSessions: ReturnType<typeof createTunnelSessions>;
  tokens: TokensService;
  tokenConversion: TokenConversionService;
  tokenGuard: TokenGuardService;
  audit: AuditService;
  eventsLog: EventsLogService;
  logs: LogsService;
  pushDevices: ReturnType<typeof createPushDevices>;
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
    /** Whether searches of jobs and logs have an index: PostgreSQL needs `pg_trgm` and the right to use it. */
    searchIndex(): Promise<boolean>;
    /** The version of SQLite, or of the PostgreSQL server. */
    version(): Promise<string>;
    /** What the store's read cache holds and did, null without one. */
    cache(): CacheStats | null;
  };
  backup: BackupService;
}

export interface SettingsDeps extends ServiceDeps {
  secretsService: SecretsService;
  cache: Map<SettingsSection, SettingsEntry>;
  /** How often settings were saved, as far as this process has heard. */
  saves: { count: number };
  validators: Set<SettingsValidator>;
  /** Unreadable sections already in the log. */
  warned: Set<SettingsSection>;
}

export interface AccountsDeps extends ServiceDeps {
  paths: Paths;
  secretsService: SecretsService;
  testers: Map<string, AccountTester>;
  /** Hear of each account that signed in, passed its test or got a credential. */
  usableListeners: Set<(accountId: string) => void>;
}

export type { RequestDeps } from './request-types.d.ts';

export interface JobsDeps extends ServiceDeps {
  paths: Paths;
  projects: ProjectsService;
}

export interface QueueDeps extends ServiceDeps {
  cancelJob: ApprovalsDeps['queue']['cancel'];
  paths: Paths;
  issues: Services['issues'];
  people: PeopleService;
  approvals: ApprovalsService;
  accounts: AccountsService;
  settings: SettingsService;
  projects: ProjectsService;
  startedAt: number;
  leaseTtlMs: number;
  backoffMs: (attempt: number) => number;
  /** Rows and nodes that one read of the holds got together. */
  shared?: {
    jobRow: (id: string) => Promise<Row | undefined>;
    offerOf: ReturnType<typeof offerReader>;
    hookedOn: ReturnType<typeof hookReader>;
    nodes: () => Promise<NodeInfo[]>;
  };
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
  /** Leaves out the chat accounts of people, which only owners read. */
  hideChats?: boolean;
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
