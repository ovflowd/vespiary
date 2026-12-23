import type { Logger } from 'pino';

import type { Paths } from '#core/types.d.ts';
import type { PushProject, Transport } from '#git/types.d.ts';
import type { Job, Project } from '#services/types.d.ts';

export type GitConfigPair = [string, string];

export interface Workspace {
  repositoryIdentity?: string | null;
  /** Where the agent runs. */
  cwd: string;
  /** The worktree's top level (cwd is below it for a folder inside a repository). */
  root: string;
  isGit: boolean;
  /** A clone of a remote (git project), not the operator's own folder. */
  remote: boolean;
  /** The shared clone (git) or the repository's top level (path). */
  repoDir: string | null;
  /** Shared git dir every worktree writes objects into. */
  commonDir: string | null;
  /** The worktree's own git dir (`<commonDir>/worktrees/<name>`). */
  gitDir: string | null;
  /** Null for detached (ro) worktrees and plain folders. */
  branch: string | null;
  reviewFiles?: string[];
  baseCommit: string | null;
  baseUpdate?: string;
  pendingMerge?: string;
  integratedTree?: string;
  /** False when an earlier attempt's worktree was reused. */
  created: boolean;
}

export type WorktreeRef = Pick<Workspace, 'root' | 'commonDir' | 'gitDir'>;

export interface AddedWorktree {
  branch: string | null;
  reviewFiles?: string[];
  baseCommit: string;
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

export interface FinalizeInput {
  observe?: import('#git/ownership.mjs').Observer;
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
  retryPush?: boolean;
  gitUser: { name: string; email: string | null };
  /** git config pairs that sign commits, or null. */
  signing: GitConfigPair[] | null;
  pushEnv: Record<string, string>;
  /** Added to the commit's environment (the signing shim's API access). */
  commitEnv?: Record<string, string>;
}

export interface FinalizeResult {
  replay?: import('./conflict-hunks.mjs').ReplayReport;
  subjectBody?: string;
  issueText?: string;
  /** Where the commit was pushed, which can be a new branch. */
  branch?: string;
  /** The tip of a landed branch that the commit could not go to. */
  landedTip?: string;
  securityAlert?: boolean;
  /** The login or the host failed before the branch was judged. */
  unanswered?: boolean;
  /** Without a commit: the unsigned recovery ref that holds the work. */
  kept?: string;
  /** Without a commit: the agent has to finish something first. */
  retryable?: boolean;
  commit: string | null;
  commits: number;
  diffStat?: string;
  testsOnlyFix?: boolean;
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
}

export interface WorkspaceManager {
  refreshBase?(
    workspace: Workspace,
    job: Job,
    project: Project,
    auth: Record<string, string>
  ): Promise<string | null>;
  compareTarget(
    workspace: Workspace,
    job: Job,
    target: string
  ): Promise<{ tested: string | null; conflicts: string[] }>;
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
}

export interface GitOptions {
  allowNoMatch?: boolean;
  input?: string;
  cwd?: string;
  env: Record<string, string>;
  timeoutMs?: number;
}

/** What the workspace modules share (see `createWorkspaceContext`). */
export interface WorkspaceContext {
  paths: Paths;
  env: Record<string, string>;
  log: Logger;
  isolated: boolean;
  /** The git dir of each repository the daemon runs git in, by its directory. */
  gitDirs: Map<string, string>;
  /** The project's URL of each shared clone. The one in its config can be a job's. */
  sources: Map<string, string>;
  run(args: string[], options: GitOptions): Promise<string>;
  probe(args: string[], options: GitOptions): Promise<string | null>;
  at(repoDir: string, timeoutMs?: number): GitOptions;
  worktreeEnv(
    workspace: WorktreeRef,
    base?: Record<string, string>
  ): Record<string, string>;
}
