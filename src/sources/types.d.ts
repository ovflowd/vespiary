import type { Logger } from 'pino';

import type { CommandResult, Paths, RunOptions } from '#core/types.d.ts';
import type { HostDeps } from '#git/types.d.ts';
import type { Services } from '#services/types.d.ts';

import type {
  FILE_REMOTE_KINDS,
  SMB_PROTECTIONS,
  WRITE_STATES,
} from './constants.mjs';

type FileRemoteKind = (typeof FILE_REMOTE_KINDS)[number];
type SmbProtection = (typeof SMB_PROTECTIONS)[number];
export type WriteState = (typeof WRITE_STATES)[number];

/** An SSH host key: its type, base64 blob and SHA-256 fingerprint. */
export interface HostKey {
  type: string;
  key: string;
  fingerprint: string;
}

/** A pinned host key, with when and by whom. */
interface PinnedHostKey extends HostKey {
  pinnedAt: number;
  pinnedBy: string | null;
}

/** An SFTP server, SCP server or Samba share file projects come from. */
export interface FileRemote {
  id: string;
  kind: FileRemoteKind;
  name: string;
  host: string;
  port: number | null;
  user: string;
  /** Samba only. */
  share: string | null;
  domain: string | null;
  /** The folder projects are relative to; `.` is the login folder. */
  root: string;
  /** Samba only: `encrypt` by default, `sign` where an admin lowered it. */
  protection: SmbProtection;
  hostKey: PinnedHostKey | null;
  auth: 'key' | 'password';
  hasSecret: boolean;
  labels: string[];
  createdAt: number;
  updatedAt: number;
}

/** What ssh needs to know of a server. */
export type SshServer = Pick<FileRemote, 'id' | 'name' | 'user' | 'port'> & {
  hostKey: Pick<HostKey, 'type' | 'key'> | null;
};

/** A remote's secrets, in memory only while one operation runs. */
export interface RemoteCredentials {
  privateKey?: string | null;
  password?: string | null;
}

/** The private files one operation runs with, removed by `dispose`. */
export interface RunFiles {
  dir: string;
  key?: string;
  knownHosts?: string;
  askpass?: string;
  smbAuth?: string;
  dispose(): Promise<void>;
}

/** The executables file remotes use, each an argv prefix. */
interface SourceBinaries {
  sftp: string[];
  scp: string[];
  ssh: string[];
  keyscan: string[];
  smbclient: string[];
}

export interface StreamOptions {
  env: Record<string, string>;
  cwd?: string;
  timeoutMs: number;
  /** A new file stdout is written to. */
  outFile: string;
  /** Kills the command when aborted. */
  signal?: AbortSignal;
}

/** How commands are run: overridable so tests use fakes. */
export interface SourceTools {
  run(
    command: string,
    args: string[],
    options: RunOptions
  ): Promise<CommandResult>;
  /** Like `run`, with binary stdout written to a file. */
  stream(
    command: string,
    args: string[],
    options: StreamOptions
  ): Promise<CommandResult>;
  bin: SourceBinaries;
  env: Record<string, string>;
}

/** One operation against a remote. */
export interface RemoteOp {
  password?: string | null;
  tools: SourceTools;
  remote: FileRemote;
  files: RunFiles;
}

export interface RunToolOptions {
  args: string[];
  /** Writes stdout to this file instead of collecting it. */
  outFile?: string;
  env: Record<string, string>;
  input?: string;
  timeoutMs: number;
  what: string;
  /** Overrides "non-zero exit means failure". */
  failed?: (result: CommandResult) => boolean;
  /**
   * What a pull writes, a tar file or a tree: the tool is killed once it
   * passes the limits.
   */
  watch?: { path: string; tar: boolean; limits: ExtractLimits };
}

export interface RemoteEntry {
  name: string;
  type: 'dir' | 'file' | 'link' | 'other';
  size: number;
}

/** What a remote path is itself: a link is never followed. */
export interface RemoteStat {
  type: RemoteEntry['type'];
  /** Permission bits, 0 to 0o777, where the transport can tell. */
  mode?: number;
}

export interface ExtractLimits {
  maxBytes: number;
  maxFiles: number;
  timeoutMs?: number;
}

export interface ExtractReport {
  files: number;
  bytes: number;
  skipped: { path: string; reason: string }[];
}

export interface WriteOp {
  action: 'put' | 'delete';
  path: string;
  /** The local file to upload, for a put. */
  local?: string;
  /** Permission bits a put sets once written: a job turned execute on or off. */
  mode?: number;
}

export interface Transport {
  /**
   * The server follows links itself (Samba), so a pull shows a linked
   * folder or file as an ordinary one: every path a write goes through is
   * looked up.
   */
  resolvesLinks?: boolean;
  list(op: RemoteOp, path: string): Promise<RemoteEntry[]>;
  /** Copies the remote root into `dest`, which must not exist yet. */
  pull(
    op: RemoteOp,
    dest: string,
    limits: ExtractLimits & { timeoutMs: number }
  ): Promise<ExtractReport | void>;
  /** What each path is, for the paths that exist. */
  inspect(
    op: RemoteOp,
    paths: string[],
    timeoutMs: number
  ): Promise<Map<string, RemoteStat>>;
  write(op: RemoteOp, ops: WriteOp[], timeoutMs: number): Promise<void>;
}

export interface SyncOptions {
  maxAgeMin: number;
  maxBytes: number;
  maxFiles: number;
  timeoutSec: number;
  exclude: string[];
}

export interface SourceGitOptions {
  cwd: string;
  timeoutMs?: number;
  /** Variables added to git's environment. */
  env?: Record<string, string>;
}

export interface SourceGit {
  run(args: string[], options: SourceGitOptions): Promise<string>;
  probe(args: string[], options: SourceGitOptions): Promise<string | null>;
  blob(cwd: string, id: string): Promise<Buffer>;
}

export interface PullInput {
  home: string;
  /** The project's id: its snapshot state is kept under it. */
  project: string;
  repoDir: string;
  remote: FileRemote;
  credentials: RemoteCredentials;
  tools: SourceTools;
  git: SourceGit;
  sync?: Partial<SyncOptions> | null;
  force?: boolean;
  clock: { now(): number };
  log?: Logger;
}

/** What the last pull of a file project found. */
export interface SnapshotState {
  pulledAt: number;
  commit: string;
  changed: boolean;
  files: number;
  bytes: number;
  skipped: { path: string; reason: string }[];
}

export interface FileChange {
  path: string;
  action: 'add' | 'modify' | 'delete';
}

export interface ChangeSet {
  changes: FileChange[];
  skipped: { path: string; reason: string }[];
}

export interface ApplyInput extends PullInput {
  write: { baseCommit: string; headCommit: string; changes: FileChange[] };
  /** Aborted when this node lost the project's write lease: never write. */
  signal?: AbortSignal;
}

export interface ApplyResult {
  state: 'applied' | 'conflict';
  conflicts: string[];
}

/** Where a write goes, as its approval showed it. */
export interface WriteTarget {
  host?: string;
  port?: number | null;
  share?: string | null;
  root?: string;
}

/** A write back to a file remote, waiting for or past its approval. */
export interface SourceWrite {
  id: string;
  projectId: string;
  remoteId: string;
  jobId: string;
  nodeId: string;
  approvalId: string | null;
  state: WriteState;
  baseCommit: string;
  headCommit: string;
  /** The remote folder the approval named; a write elsewhere is refused. */
  target: WriteTarget;
  changes: FileChange[];
  skipped: { path: string; reason: string }[];
  /** Conflicting paths, or why applying failed. */
  conflicts: string[];
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

/** What the sources manager works with, in the daemon or the executor. */
export interface SourcesDeps {
  services: Services;
  paths: Paths;
  tools: SourceTools;
  git: SourceGit;
  clock: { now(): number };
  log: Logger;
  nodeId: string;
}

/** fetch, as the repository listing calls it (tests pass a fake). */
export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    redirect?: RequestRedirect;
    signal?: AbortSignal;
  }
) => Promise<Response>;

/** One host API: fetch, its base URL and the Authorization header. */
export interface HostApi {
  fetch: FetchLike;
  base: string;
  auth: string | null;
}

/** A repository as the import dialog shows it. */
export interface HostRepo {
  /** GitLab's numeric id, else the path. */
  id: string;
  /** `owner/repo` or `group/sub/project`. */
  path: string;
  defaultBranch: string | null;
  private: boolean;
  /** Whether the credential can push; null when the host does not say. */
  canPush: boolean | null;
  cloneUrl: string | null;
  sshUrl: string | null;
  webUrl: string | null;
  description: string | null;
  /**
   * When it last changed: GitHub's last push, GitLab's last activity,
   * Gitea's last update. Null when the host does not say, or in a listing
   * cached before Vespiary read it.
   */
  updatedAt?: number | null;
}

export interface BranchList {
  branches: string[];
  defaultBranch: string | null;
}

export interface PathOptions {
  /** Apply Windows naming restrictions to Samba paths. */
  smb?: boolean;
}
export interface WriteOutcome {
  /** Final state recorded for the approved write. */
  write: SourceWrite;
  /** Project name shown in the alert. */
  project: string;
}
export interface ProjectRemote {
  /** Rooted at the project's folder. */
  remote: FileRemote;
  credentials: RemoteCredentials;
}
export interface ChangeSummary {
  /** Approval text within the character budget. */
  text: string;
  /** Only deletions visible to the approver remain eligible. */
  set: ChangeSet;
}

export interface GitImportDeps {
  /** The services */
  services: Services;
  /** fetch, the clock and the git binary */
  host: HostDeps;
  /** VESPIARY_HOME, for credential helpers */
  home: string;
}

export interface SourcesModuleOptions {
  tools?: SourceTools;
  fetch?: FetchLike;
  /** Time between sweeps in milliseconds. */
  intervalMs?: number;
}
