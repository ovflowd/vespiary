import type { Logger } from 'pino';
import type { output } from 'zod';

import type { getQueue, getUsage } from '#cluster/queue.mjs';
import type { Paths } from '#core/types.d.ts';
import type { GitModuleOptions } from '#git/host-deps.mjs';
import type { GitGrant } from '#git/types.d.ts';
import type {
  AccountCredential,
  Detector,
  DetectResult,
  Invocation,
} from '#providers/types.d.ts';
import type { Commands } from '#security/deployed-hooks.mjs';
import type { LeasedJob, Project } from '#services/types.d.ts';
import type { SourceTools } from '#sources/types.d.ts';
import type { ModuleContext } from '#src/types.d.ts';

import type { protectsWrappers, launchLimits } from './controls.mjs';
import type { GitGrants } from './git-access/grants.mjs';
import type { jobActivity } from './job-activity.mjs';
import type { poolGroup } from './pool/cgroup.mjs';
import type { sampleSlice, sampleCapacityHost } from './pool/index.mjs';
import type { LaunchState, StartProbe } from './start-probe-types.d.ts';
import type { Declaration } from './tool-policy.mjs';
import type {
  FinalizeResult,
  GitConfigPair,
  GuardSnapshot,
  Workspace,
  WorkspaceManager,
} from './workspace-types.d.ts';
import type { LaunchSpec, PidInfo } from './wrapper-types.d.ts';

export type * from './workspace-types.d.ts';
export type * from './wrapper-types.d.ts';

export type LauncherKind = 'systemd' | 'detached' | 'isolated';
export type StopReason =
  | 'cancelled'
  | 'timeout'
  | 'lost'
  | 'memory-pause'
  | 'stalled';

/** What the processes of a job did so far; null where nobody can tell. */
export interface JobActivity {
  /** Processor time of its control group or process tree, in µs. */
  cpuUsec: number | null;
  /** Bytes its processes read and wrote, files and sockets alike. */
  ioBytes: number | null;
}

/** The last look at a running job, and how long it has done nothing. */
export interface QuietJob extends JobActivity {
  at: number;
  /** Size and time of its logs. */
  output: string;
  quietMs: number;
}
export type JobPhase = 'preparing' | 'launched';

/** Agent access a primary minted for a job one of its satellites runs (C: `RemoteLeasedJob`). */
export interface AgentAccess {
  context?: string;
  /** Where the job may suggest memories, null for nowhere. */
  suggestionScope?: 'project' | 'person' | null;
  issueData?: string;
  token: string;
  mcpUrl: string;
  expiresAt: number | null;
}

/** A leased job. On a satellite it also carries the primary's project and agent access. */
export type ExecJob = LeasedJob & {
  /** Frozen on this node so edits to its defaults only affect later leases. */
  reservedCores?: number | null;
  /** Local send time of the request that granted or renewed a deferred lease. */
  leaseSentAt?: number;
  project?: Project;
  agent?: AgentAccess;
  restart?: Pick<Workspace, 'repositoryIdentity'>;
  /** From the grant this run started with. */
  checkedLater?: boolean;
  /** A merge commit would prevent replay of the reviewed range. */
  rebaseQueue?: boolean;
  /** Resolved by the primary for satellite jobs. */
  firstFixModel?: string;
  /** From the same grant: what its gate runs instead of the merge queue's checks. */
  jobChecks?: string[][];
  /** From the same grant: what its gate may leave out. */
  jobSteps?: import('#git/types.d.ts').JobSteps;
  /** Names of the checks that the gate left out on the author's word. */
  leftOut?: string[];
  /** A satellite's own checks, which its gate runs next to `jobChecks`. */
  ownChecks?: string[][];
};

/** Isolated: the login files copied into the job's own account home, by name, with the login they last got from it. */
export interface LentLogin {
  accountId: string;
  files: Record<string, string>;
  /** Who the logins belonged to when the job started, for files that say (absent: an older daemon's job). */
  owners?: Record<string, string | null>;
  /** The job got a newer login while it ran, so a refusal may be about the one before. */
  replaced?: boolean;
  /** The login the job holds, if a job renewed it: the account gets it back once when another CLI clears it. */
  renewed?: Record<string, string | undefined>;
}

/** One copy of an account's login file. */
export interface LoginCopy {
  path: string;
  mode: number;
  /** The login it last got from the account's own file, and its owner. */
  lent: { key: string; owner: string | null; renewed?: string };
  /** Its CLI is gone: its login may still be taken, but it gets none. */
  ended?: boolean;
  /** What leveling did: took its login for the account, or gave it the account's. */
  event?: 'taken' | 'given';
}

/**
 * Persisted per job in the daemon's own `executor/<id>.json` (0600, outside everything an agent can write) so a
 * restarted daemon can pick the job up again. Holds the lease token, which is why it is deleted when the job ends.
 */
export interface JobState {
  /** Old wrapper status cannot certify a checkout being updated. */
  refreshing?: string;
  previousReport?: string;
  hookCommands?: Commands;
  job: ExecJob;
  /** This launch: status and pid files of another one are ignored. */
  attempt: string;
  phase: JobPhase;
  accountId: string | null;
  accountLabel?: string | null;
  /** The credential it runs with, by fingerprint: null for a login (absent: an older daemon's job). */
  accountKey?: string | null;
  model: string | null;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  workspace: Workspace | null;
  guard: GuardSnapshot | null;
  push: boolean;
  /** Already committed and pinned while waiting for a push credential. */
  pendingPush?: FinalizeResult;
  pushCredentialRetries?: number;
  localBranches?: boolean;
  tokenId: string | null;
  /** Written with credentials (MCP config): removed at the end. */
  secretFiles: string[];
  catalogRoot?: string;
  /** Its approved MCP servers, kept here because an agent's user can write in the job directory. */
  catalogServers?: Declaration[];
  closeCatalog?: () => Promise<void>;
  lentLogin: LentLogin | null;
  fixLogin?: LentLogin & { provider: string };
  /** Another account the first fix uses, also in that account's own home. */
  fixAccountId?: string;
  /** The key of each login in the account's own home when a job that runs there chose it, by file (absent: a copy, or an older daemon's job). */
  ownLogins?: Record<string, string>;
  /** Set when the agent starts (setup does not count). */
  timeoutAt: number | null;
  timeoutMin: number;
  launchedAt: number | null;
  launcher: LauncherKind | null;
  /**
   * Isolated: the wrapper as the agent launcher answered before any code of the job ran, and the control group the
   * kernel had it in (absent: an older daemon's job). The pid file is the agent user's and cannot replace it.
   */
  wrapper?: Pick<PidInfo, 'pid' | 'startTime'> & { group: string };
  /** Isolated: what the wrapper signs its status with, given to it over the launcher's connection. */
  statusKey?: string;
  usageRecorded: boolean;
  /** Stopped as hung, after this many minutes without activity. */
  stalledMin?: number;
  memoryPausedAt?: number;
  memoryThrottled?: boolean;
  /** When the soft limit was last raised: others leave that growth free for a while. */
  memoryRaisedAt?: number;
}

/** A job this node runs, with what only lives in memory. */
export interface TrackedJob {
  /** Kept in memory only, never read back from the job directory. */
  continuation?: {
    env: Record<string, string>;
    spec: LaunchSpec;
    args: string[];
  };
  usageWrite?: Promise<void>;
  nextUsageAt?: number;
  lastUsage?: string;
  /** The usage file that was read last. */
  usageFile?: string;
  /** When a status that did not count is read again. */
  nextStatusAt?: number;
  /** It ended, and is finished once Git runs in its sandbox and the database answers again. */
  waitsForGit?: boolean;
  /** When its end is tried again. */
  nextEndAt?: number;
  /** How often its end was tried again after Git failed it and worked again. */
  endTries?: number;
  limits?: output<typeof launchLimits>;
  resourceError?: string;
  memoryPeak?: number;
  memoryControl?: boolean;
  oomGroup?: string;
  resourceWatch?: AbortController;
  id: string;
  token: string;
  state: JobState;
  pid: PidInfo | null;
  stopping: StopReason | null;
  /** A restart of the node ended it, not its own work. */
  endedByRestart?: boolean;
  /** How the job looked last, while it can be taken for hung. */
  quiet?: QuietJob;
  /** It waited for sub-jobs or an approval when the queue was last asked. */
  waited?: boolean;
  /** The stop has been sent. */
  signalled: boolean;
  finishing: boolean;
  /** Finishing, but its processes still have to end by themselves. */
  ending?: boolean;
  /** Why the status that is there does not count. */
  statusProblem?: string;
  /** Something other than its wrapper wrote a status for it. */
  forged?: boolean;
  /** Which file of its folder the daemon could not read, and why. */
  unreadable?: string;
  /** The owner was told so. */
  unreadableReported?: boolean;
  /** complete/fail went through: the lease is gone. */
  settled: boolean;
  /** When the lease was last known to be ours (clock). */
  renewedAt: number;
  killTimer: NodeJS.Timeout | null;
}

/** Runs jobs through this agent launcher as the agent user. */
export interface Isolation {
  socket: string;
  user: string | null;
  uid: number | null;
}

/** What the kernel knows about the processes of isolated jobs (job-group.mjs). */
export interface JobGroups {
  groupOf(pid: number): Promise<string | null>;
  groupRuns(group: string): Promise<boolean>;
  unexpectedManager(uid: number): Promise<boolean>;
}

export interface ExecutorOptions {
  jobGroups?: JobGroups;
  protectsWrappers?: typeof protectsWrappers;
  getSlice?: typeof poolGroup;
  sampleCapacityHost?: typeof sampleCapacityHost;
  sampleSlice?: typeof sampleSlice;
  sampleJobActivity?: typeof jobActivity;
  /** How often to look for work (also on queue events). */
  pollMs?: number;
  heartbeatMs?: number;
  /** How often running jobs are checked for exit. */
  monitorMs?: number;
  /** SIGTERM to SIGKILL. */
  cancelGraceMs?: number;
  /** How long an isolated job's processes may take to end by themselves, before they are killed. */
  endGraceMs?: number;
  /** The queue's lease TTL: a job whose lease could not be renewed for most of it is stopped first. */
  leaseTtlMs?: number;
  /** First delay when recording a result fails (doubles each time). */
  retryMs?: number;
  wrapperArgv?: (jobId: string, home: string) => string[];
  /** Base URL agents use for MCP and the gate (default: derived from config). */
  apiUrl?: string | null;
  /** Environment the job env is derived from. */
  env?: NodeJS.ProcessEnv;
  accountCooldownMs?: number;
  /** Run jobs through this agent launcher, as this uid (default: `executor.agentUser`/`agentSocket`). */
  isolation?: { socket: string; uid: number };
  /** How git grants reach hosts (tests pass a fake fetch). */
  git?: GitModuleOptions;
  /** sftp, scp and smbclient for file projects (tests pass fakes). */
  sourceTools?: SourceTools;
}

export interface ExecutorTimings {
  pollMs: number;
  heartbeatMs: number;
  monitorMs: number;
  cancelGraceMs: number;
  endGraceMs: number;
  retryMs: number;
  accountCooldownMs: number;
  /** Since the last renewal that went through, when a job is stopped so it is gone before its lease runs out. */
  fenceAfterMs: (leaseTtlMs?: number) => number;
}

/** What changes while the executor runs. */
export interface ExecutorFlags extends LaunchState {
  running: boolean;
  /**
   * Nothing is leased until the jobs this node held are reattached (and the
   * agent launcher checks out), nor once the primary refuses the node token.
   */
  ready: boolean;
  filling: boolean;
  readying: boolean;
  readyFailures: number;
  readySkips: number;
  /** Why the executor is not ready, for the status route (doctor); null once ready. */
  notReady: string | null;
  agentUid: number | null;
  /** The owner was told that the agent user runs a service manager. */
  managerReported: boolean;
  /** Whether the Git jail failed its last try, null before the first. */
  jailBroken: boolean | null;
  systemd: boolean | null;
}

/** Everything the executor's modules share: the module context, settings and the jobs in flight. */
export interface ExecutorRuntime {
  ctx: ModuleContext;
  paths: Paths;
  log: Logger;
  queue: ReturnType<typeof getQueue>;
  /** Where git grants come from: the store, or the primary on a satellite. */
  git: GitGrants;
  usage: ReturnType<typeof getUsage>;
  baseEnv: NodeJS.ProcessEnv;
  getSlice: typeof poolGroup;
  sampleCapacityHost: typeof sampleCapacityHost;
  sampleSlice: typeof sampleSlice;
  sampleJobActivity: typeof jobActivity;
  jobGroups: JobGroups;
  protectsWrappers: typeof protectsWrappers;
  gitEnvironment: Record<string, string>;
  /** sftp, scp and smbclient for file projects' snapshots and writes. */
  sourceTools: SourceTools;
  workspaces: WorkspaceManager;
  detector: Detector;
  timings: ExecutorTimings;
  apiUrl: string | null | undefined;
  wrapperArgv: (jobId: string, home: string) => string[];
  isolation: Isolation | null;
  isolated: boolean;
  tracked: Map<string, TrackedJob>;
  /** Leases of a job whose previous attempt on this node is still stopping: launched once it is gone. */
  deferred: Map<string, ExecJob>;
  poolGroup?: {
    broker: boolean;
    path: string | null;
    max: number;
    until: number;
  };
  memoryPressureSince?: number;
  memoryHealthySince?: number;
  /** When a job was last seen stalled by its own soft limit. */
  memoryHeldAt?: number;
  /** Since when a job stalls at its soft limit with no room to raise it. */
  memoryStarvedSince?: number;
  inflight: Set<Promise<unknown>>;
  flags: ExecutorFlags;
  /** Frees the job's slot and starts a lease of the same job that waited for it. */
  release: (item: TrackedJob) => void;
}

export interface SigningSettings {
  enabled: boolean;
  socket: string;
  publicKey: string | null;
}

/** What `prepare` hands to the launch. */
export interface PreparedJob {
  env: Record<string, string>;
  account: AccountCredential | null;
  workspace: Workspace;
}

/** The part of a job's executor state other modules may read (metrics): never the lease token or credentials. */
export interface JobSummary {
  phase: JobPhase;
  launcher: LauncherKind | null;
  wrapper: JobState['wrapper'] | null;
  worktree: string | null;
}

/** How a job's agent reaches Vespiary. */
export interface AgentEndpoint {
  /** The API's base URL. */
  url: string;
  mcpUrl: string;
  token: string;
}

export interface LaunchSpecInput {
  reviewResume?: string[];
  comparison?: Pick<
    LaunchSpec,
    'readers' | 'checkBase' | 'targetRuns' | 'allowInherited'
  >;
  invocation: Invocation;
  gate?: LaunchSpec['gate'];
  prePush: NonNullable<LaunchSpec['prePush']>;
  workspace: Workspace;
  setup: LaunchSpec['setup'];
  /** `swarm.jobTimeoutMin`. */
  jobTimeoutMin: number;
}

export interface AgentEnvInput {
  workspace: Pick<Workspace, 'root' | 'isGit'>;
  reviewExport?: boolean;
  /** Whether the job changes the repository. */
  writes?: boolean;
  scratch?: string;
  jobId: string;
  project: Project;
  endpoint: AgentEndpoint | null;
  signing: GitConfigPair[] | null;
  /** `user.name` and `user.email` from the job's git profile. */
  identity: GitConfigPair[];
  invocation: Invocation;
}

/** A job's project, provider, account and workspace, once resolved. */
export interface ResolvedJob {
  project: Project;
  detected: DetectResult;
  account: AccountCredential | null;
  workspace: Workspace;
  grant: GitGrant;
}

export interface ExecutorJobStatus {
  id: string;
  provider: string;
  phase: JobPhase;
  pid: number | null;
  agentPid: number | null;
  stopping: StopReason | null;
  worktree: string | null;
  launcher: LauncherKind | null;
}

/** How many jobs a node runs at once, and where the number comes from. */
export interface JobCapacity {
  /** The jobs it runs at once now; null when not known on this node. */
  limit: number | null;
  /**
   * `capabilities` without the `agents` capability (0), `dashboard` as set for
   * the node in the dashboard, `node` from its own `cluster.capacity`,
   * `settings` from `swarm.maxConcurrentJobs`.
   */
  source: 'capabilities' | 'dashboard' | 'node' | 'settings';
  /** `cluster.capacity` in the node's config, or null when unset. */
  node: number | null;
  /** `swarm.maxConcurrentJobs` of the settings it reads, or null when unknown here. */
  settings: number | null;
  /** What the dashboard set for the node, when it set a number. */
  dashboard?: number;
  /** Runner slots running on it, which take their share of its capacity. */
  runnerSlots: number;
}

export interface ExecutorStatus {
  nodeId: string;
  ready: boolean;
  notReady: string | null;
  capacity: number;
  /** Where `capacity` comes from. */
  jobCapacity: JobCapacity;
  launcher: LauncherKind | null;
  jobs: ExecutorJobStatus[];
  deferred: string[];
  /** Only when asked for, and only to admins. */
  probe?: StartProbe;
}

export interface Executor {
  start(): Promise<void>;
  /** Stops scheduling. Running agents keep running and are reattached by the next start. */
  stop(): Promise<void>;
  status(): Promise<ExecutorStatus>;
  probe(): Promise<StartProbe>;
  poke(): Promise<void>;
  check(): Promise<void>;
  beat(): Promise<void>;
}

export type { StartProbe };
