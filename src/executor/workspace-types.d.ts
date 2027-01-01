import type { Logger } from 'pino';

import type { Settings } from '#config/types.d.ts';
import type { Paths } from '#core/types.d.ts';
import type { Observer } from '#git/branches/ownership.mjs';
import type { Names } from '#git/commit-names.mjs';
import type { PushProject, Transport } from '#git/types.d.ts';
import type { FailureKind, Job, Project } from '#services/types.d.ts';

import type { ReplayReport } from './conflict-hunks.mjs';

export type GitConfigPair = [string, string];

/** A file of a commit, as `git ls-tree` lists it. */
export interface InstructionFile {
  mode: string;
  id: string;
  path: string;
}

export interface Workspace {
  /** Whether earlier edits are here, on a retry. */
  recovered?: boolean;
  /** Whether the branch has commits of an earlier attempt, on a retry. */
  earlierCommits?: boolean;
  repositoryIdentity?: string | null;
  /** Where the agent runs. */
  cwd: string;
  /** The worktree's top level (cwd is below it for a folder inside a repository). */
  root: string;
  isGit: boolean;
  /** A clone of a remote (git project), not the operator's own folder. */
  remote: boolean;
  /** Where the host has the project's default branch, for a clone. */
  defaultTip?: string | null;
  /** The shared clone (git) or the repository's top level (path). */
  repoDir: string | null;
  /** Shared git dir every worktree writes objects into. */
  commonDir: string | null;
  /** The worktree's own git dir (`<commonDir>/worktrees/<name>`). */
  gitDir: string | null;
  /** A review's own repository, where its checkout points. */
  history?: string;
  /** Git reads from these git dirs, whatever the checkout's `.git` says. */
  pinned?: boolean;
  /** Null for detached (ro) worktrees and plain folders. */
  branch: string | null;
  reviewFiles?: string[];
  baseCommit: string | null;
  /** Host branch selected when the base commit was resolved. */
  checkedOutBase?: string;
  baseUpdate?: string;
  /** What a review may follow, from a commit its author did not write. */
  instructions?: InstructionFile[];
  pendingMerge?: string;
  integratedTree?: string;
  /** For a check job of the queue: a digest of the tree, parents and message
   * of the commit it tests. */
  testedContent?: string;
  /** False when an earlier attempt's worktree was reused. */
  created: boolean;
}

export type WorktreeRef = Pick<
  Workspace,
  'root' | 'commonDir' | 'gitDir' | 'pinned'
>;

export interface AddedWorktree {
  branch: string | null;
  reviewFiles?: string[];
  baseCommit: string;
  checkedOutBase?: string;
  created: boolean;
  gitDir: string;
}

export interface WorktreeRequest {
  job: Job;
  repoDir: string;
  worktree: string;
  remote: boolean;
  commonDir: string;
  /** The job's git credential, which only a fetch may use. */
  auth?: Record<string, string>;
}

export interface GuardSnapshot {
  /** Protected keys of the shared repository config, in file order. */
  config: GitConfigPair[];
  /**
   * The same of its `config.worktree`. Left out where agents run as another
   * user, and by earlier releases.
   */
  worktreeConfig?: GitConfigPair[];
  shallow: boolean;
}

export interface RepairInput {
  commonDir: string | null;
  snapshot: GuardSnapshot | null;
  evidenceDir: string;
  remote: boolean;
}

type LandingWatcher = ReturnType<
  typeof import('#git/queue/publications.mjs').watchLandings
>;
type BranchOwner = ReturnType<
  typeof import('#git/branches/ownership.mjs').jobBranchOwner
>;
export interface FinalizeInput {
  names?: Names;
  landings?: LandingWatcher;
  owner?: BranchOwner;
  observe?: Observer;
  project?: PushProject;
  account?: Transport | null;
  branchRules?: string[];
  messagePath?: string;
  trailers?: unknown;
  model?: string | null;
  workspace: Workspace;
  job: Job;
  push: boolean;
  /** Keep the commit reachable for a push that cannot happen now. */
  pin?: boolean;
  /** Publish this saved result without redoing the commit or integration. */
  pendingPush?: FinalizeResult;
  retryPush?: boolean;
  gitUser: { name: string; email: string | null };
  /** git config pairs that sign commits, or null. */
  signing: GitConfigPair[] | null;
  pushEnv: Record<string, string>;
  /** Added to the commit's environment (the signing shim's API access). */
  commitEnv?: Record<string, string>;
  /** Set when Vespiary writes the final commits itself. */
  seal?: SealPlan;
}

export interface FinalNote {
  /** Up to here a job's branch is final. */
  commit: string;
  /** In a folder: what its other branches had before the agent started. */
  others?: string[];
}

export interface SealPlan {
  /** Makes the armored signature of a commit, or null for none. */
  sign: ((data: Buffer) => Promise<string>) | null;
  /** The daemon fetched from the Git host after the agent was done. */
  fetched: boolean;
  /** Throws once the job was stopped. */
  check(): void;
  /** Notes the newest final commit before it is pushed. */
  record(commit: string): Promise<void>;
}

export interface FinalizeResult {
  /** Satellite receipt for a confirmed fast-forward. */
  replacedCommit?: string;
  replay?: ReplayReport;
  subjectBody?: string;
  issueText?: string;
  /** Where the commit was pushed, which can be a new branch. */
  branch?: string;
  /** The tip of a landed branch that the commit could not go to. */
  landedTip?: string;
  /** Reviewed tip left on a protected branch without proof of ownership. */
  leftBehindTip?: string;
  securityAlert?: boolean;
  /** What failed, if it was not the work. */
  failureKind?: FailureKind;
  /** The login or the host failed before the branch was judged. */
  unanswered?: boolean;
  /** Without a commit: the unsigned recovery ref that holds the work. */
  kept?: string;
  /** Without a commit: the agent has to finish something first. */
  retryable?: boolean;
  /** With a commit: the database went away before the push was done. */
  storeAway?: boolean;
  commit: string | null;
  commits: number;
  diffStat?: string;
  testsOnlyFix?: boolean;
  /** Only tests changed, and none was removed. */
  testsKept?: boolean;
  committed: boolean;
  pushed: boolean;
  error: string | null;
}

export interface WorkspaceManagerDeps {
  paths: Paths;
  /** The git environment (see `gitEnv`). */
  env: Record<string, string>;
  log: Logger;
  /**
   * Agents run as another user and can write the shared repositories and worktrees, so the daemon's own git
   * commands never run hooks or an fsmonitor, and never trust what a worktree's `.git` file or a `commondir` file
   * point at.
   */
  isolated?: boolean;
  /** Hears of a clone that is sound, was repaired or stays damaged. */
  cloneState?: (report: CloneReport) => Promise<void>;
}

/** What became of a project's clone. */
export interface CloneReport {
  project: Project;
  state: 'sound' | 'repaired' | 'damaged';
  /** What the alert says, for the last two. */
  text?: string;
}

export interface WorkspaceManager {
  saveUnfinished(
    workspace: Workspace,
    job: Job,
    project: Project
  ): Promise<void>;
  refreshBase?(
    workspace: Workspace,
    job: Job,
    project: Project,
    auth: Record<string, string>
  ): Promise<string | null>;
  integrateTarget?(
    workspace: Workspace,
    job: Job,
    project: Project,
    remote: { target: string; auth: Record<string, string> }
  ): Promise<Workspace>;
  compareTarget(
    workspace: Workspace,
    job: Job,
    target: string
  ): Promise<{ tested: string | null; conflicts: string[]; kept?: boolean }>;
  /**
   * `auth` is added to the environment of clone and fetch; `before` runs
   * first, under the project's lock (a file project's snapshot).
   */
  prepare(
    job: Job,
    project: Project,
    auth?: Record<string, string>,
    before?: () => Promise<void>
  ): Promise<Workspace>;
  snapshot(commonDir: string | null): Promise<GuardSnapshot | null>;
  repair(input: RepairInput): Promise<string[]>;
  finalize(input: FinalizeInput): Promise<FinalizeResult>;
  start(workspace: Workspace): Promise<FinalNote>;
}

export interface GitOptions {
  /** The branch of the job, for a commit in its checkout. */
  branch?: string | null;
  allowNoMatch?: boolean;
  input?: string | Uint8Array;
  encoding?: 'utf8' | 'latin1';
  cwd?: string;
  env: Record<string, string>;
  timeoutMs?: number;
  /** What a command in the jail gets as the list of checkouts. */
  list?: string;
}

/** The Git folder that checkouts share, and the one of a single checkout. */
export interface GitFolders {
  common: string;
  gitDir: string;
}

/** What a Git command sees in the jail (see `git-jail/index.mjs`). */
export interface JailPlace {
  /** Where it starts. */
  cwd: string;
  /** What runs there in place of Git. */
  argv?: string[];
  /** The Git folder jobs share. Its config, hooks and info are read-only. */
  common?: string;
  /** The Git folder of an owner's checkout. */
  gitDir?: string;
  /** The command changes the config there. */
  settings?: boolean;
  /** The checkout. */
  tree?: string;
  /** An empty folder stands in for the checkout. */
  closedTree?: boolean;
  /** One stands in for the list of checkouts in the shared folder. */
  noCheckouts?: boolean;
  /** This folder does. */
  list?: string;
  /** Other folders it writes to. */
  own?: string[];
  /** Files and folders it only reads. */
  read?: string[];
  /** The `.git` file of an owner's folder: a copy of it, and where it belongs. */
  link?: { copy: string; file: string };
  /** It reaches hosts. */
  network?: boolean;
  /** It talks to a program outside through a socket. */
  sockets?: boolean;
  /** Variables that name its repository. */
  env?: Record<string, string>;
}

/** How a login or a remote reaches a Git command in the jail. */
export interface JailRemote {
  env: Record<string, string>;
  pairs: GitConfigPair[];
  place: Partial<JailPlace>;
  /** What a program outside said about the connection. */
  said?(): string;
  /** What the user named for it and the jail does not have, with the reasons. */
  missing?: string;
  close?(): Promise<void>;
}

/** What the workspace modules share (see `createWorkspaceContext`). */
export interface WorkspaceContext {
  paths: Paths;
  env: Record<string, string>;
  log: Logger;
  isolated: boolean;
  cloneState: (report: CloneReport) => Promise<void>;
  /** The git dir of each repository the daemon runs git in, by its directory. */
  gitDirs: Map<string, string>;
  /** The project's URL of each shared clone. The one in its config can be a job's. */
  sources: Map<string, string>;
  /**
   * The commits of the host's branches by shared clone, as `refs/remotes/origin/*`,
   * from its answer to the last fetch. The clone's own ones can be a job's.
   */
  tips: Map<string, Map<string, string>>;
  /** Git dirs that a job of this daemon found no empty or cut off file in. */
  scanned: Set<string>;
  run(args: string[], options: GitOptions): Promise<string>;
  probe(args: string[], options: GitOptions): Promise<string | null>;
  at(repoDir: string, timeoutMs?: number): GitOptions;
  worktreeEnv(
    workspace: WorktreeRef,
    base?: Record<string, string>
  ): Record<string, string>;
}

/** Saved object and the conditions under which it can be sent. */
export interface SavedCommit {
  names?: Names;
  /** Exact object to publish. */
  commit: string;
  /** Require a new branch or allow recovery of an earlier attempt. */
  createOnly?: 'absent' | 'recover';
  /** Starting revision supplied by the job, before validation. */
  start?: unknown;
}

/** Data available before choosing and verifying a destination. */
export interface PublicationInput extends SavedCommit {
  landings?: LandingWatcher;
  owner?: BranchOwner;
  /** Observe host requests when configured. */
  observe?: Observer;
  /** Additional protected branch patterns. */
  branchRules?: string[];
  /** Trusted Git runner override. */
  context?: Pick<WorkspaceContext, 'run'>;
  /** Current project settings. */
  project: PushProject;
  /** Selected transport grant, if any. */
  account?: Transport | null;
  /** Recorded repository identity awaiting verification. */
  identity: unknown;
  /** Job that owns the branch. */
  id: string;
  /** Branch in the saved job record. */
  recordedBranch?: string | null;
  /** Requested branch, null for automatic selection. */
  branch: string | null;
  /** Local repository and transport settings. */
  options: GitOptions;
  /** Environment for the authenticated push. */
  env: GitOptions['env'];
}

/** Host checks use the short branch name and the observed remote state. */
export interface ProtectionTarget {
  /** Verified remote. */
  url: string;
  /** Short branch name. */
  branch: string;
  /** Whether the branch was advertised. */
  exists: boolean;
  /** Tip pinned by the executor's lease. */
  expected?: string;
  /** Keep archive restoration closed to all rules. */
  restore?: boolean;
  /** Observe requests to the host. */
  observe?: Observer;
  /** Project-specific protection policy. */
  protection?: PushProject['protection'];
  /** Transport grant for API calls. */
  account?: Transport | null;
}

/** Git checks require the full ref and a trusted runner. */
export interface VerifiedRef {
  landings?: LandingWatcher;
  /** Verified remote. */
  url: string;
  /** Full destination ref. */
  ref: string;
  /** Protected branch patterns. */
  branchRules: string[];
  /** Runner for trusted operations. */
  context: Pick<WorkspaceContext, 'run'>;
  /** Observe host requests. */
  observe?: Observer;
}

export interface PublicationTarget extends SavedCommit, VerifiedRef {
  custom?: { identity: string; owner?: BranchOwner };
  /** Protection inputs before probing for an existing ref. */
  destination: Omit<ProtectionTarget, 'exists'>;
}

/** Lines [from,to) of the old version and their replacement. */
export interface Edit {
  from: number;
  to: number;
  removed: string[];
  added: string[];
}
/** Overlapping edits in the review and its target. */
export interface Region {
  from: number;
  to: number;
  reviewed: Edit[];
  target: Edit[];
}
/** A missing file has mode 000000. */
export interface File {
  mode: string;
  blob: string;
}
export interface Change {
  before: File;
  after: File;
}
/** Differences keyed by path. */
export type Changes = Map<string, Change>;

/** Executor defaults at the time the branch is saved. */
export type ExecutorSettings = Settings['executor'];
/** Why a successful agent run could not be published. */
export interface Failure {
  /** Diagnostic returned to the job. */
  error: string;
  /** Failure classification for retry handling. */
  kind?: FailureKind;
  /** Whether another attempt can succeed. */
  retryable?: boolean;
  /** Whether the target advanced during the job. */
  baseMoved?: boolean;
}
/** Git object IDs and optional symbolic targets keyed by full ref. */
export type Refs = Map<string, { id: string; link: string }>;
