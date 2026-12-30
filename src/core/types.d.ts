export interface Clock {
  now(): number;
}

export interface StoreClock extends Clock {
  /** Measures the offset to the store's clock and returns it in ms. */
  sync(): Promise<number>;
}

export interface VespiaryEvent {
  /** The events table id; undefined on an event only the bus carries. */
  id: number;
  at: number;
  type: string;
  nodeId: string;
  subjectKind: string | null;
  subjectId: string | null;
  data: Record<string, unknown>;
  /** Severity, one of `LOG_LEVELS`; absent on rows written before levels. */
  level?: number | null;
  /** True when tailed from another cluster node. */
  remote?: boolean;
}

export type EventListener = (event: VespiaryEvent) => void;

export type EventErrorHandler = (error: unknown, event: VespiaryEvent) => void;

export interface Sealed {
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

export interface Secrets {
  vapid: { publicKey: string; sign(data: string): string };
  seal(plaintext: string | Buffer, aad?: string): Sealed;
  open(sealed: Sealed, aad?: string): Buffer;
  /** Seals into the compact `v1.<nonce>.<ciphertext>.<tag>` form. */
  sealToString(plaintext: string | Buffer, aad?: string): string;
  openString(text: string, aad?: string): Buffer;
  /** A keyed digest of a value for one use, the same wherever the key is. */
  mac(use: string, value: string): string;
  /** The first 8 hex characters of sha256(key). */
  keyId: string;
  /**
   * The id under which nodes keep the accounts they have from this primary.
   * It comes from the master key, so every member has the same one, and a new
   * address or a restored database does not change it. Nodes take a primary's
   * word for it, so it is shown nowhere else.
   */
  primaryId: string;
  /**
   * 8 hex characters that tell two values apart without revealing either:
   * keyed with the master key, so nobody can test a guessed (or reused)
   * secret against it offline, and it differs between instances.
   */
  fingerprint(value: string | Buffer): string;
}

export interface MasterKeySource {
  file?: string | null;
  env?: string | null;
}

export interface CommandResult {
  /** The exit code; null when the command could not start or timed out. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Why it did not run: the spawn error's message, or the timeout. */
  error?: string;
  /** ENOENT, EACCES, ETIMEDOUT, ... */
  errorCode?: string;
}

export interface RunOptions {
  /** Defaults to `minimalEnv(process.env)`, never the whole environment. */
  env?: Record<string, string | undefined>;
  cwd?: string;
  timeoutMs?: number;
  /** Written to the command's stdin, which is then closed. */
  input?: string | Uint8Array;
  /** Of the output. `latin1` keeps bytes that are not UTF-8. */
  encoding?: 'utf8' | 'latin1';
  /** Kills the command when aborted. */
  signal?: AbortSignal;
}

export interface OpenedEntry {
  handle: import('node:fs/promises').FileHandle;
  size: number;
  uid: number;
  mode: number;
}

export interface ReadLimit {
  before?: number;
  maxBytes?: number;
}

export interface TailResult {
  next?: number;
  text: string;
  size: number;
}

export interface ChunkResult {
  text: string;
  offset: number;
}

export interface SocketFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
}

export interface LoggerOptions {
  level?: string;
  destination?: import('pino').DestinationStream;
  base?: Record<string, unknown>;
}

export interface JobPaths {
  dir: string;
  prompt: string;
  output: string;
  stderr: string;
  setup: string;
  result: string;
  status: string;
  pidfile: string;
  scratch: string;
}

export interface Paths {
  home: string;
  config: string;
  masterKey: string;
  nodeId: string;
  db: string;
  run: string;
  socket: string;
  pidfile: string;
  reposDir: string;
  worktreesDir: string;
  jobsDir: string;
  files: string;
  logs: string;
  orchestrator: string;
  /** A project's shared clone. */
  repo(project: string): string;
  /** A project's worktrees directory, or one job's worktree in it. */
  worktree(project: string, jobId?: string): string;
  /** A job's directory and the files in it. */
  job(jobId: string): JobPaths;
}

/** Options for reporting listener failures. */
export interface EventBusOptions {
  /** Receives the error and the event that was being delivered. */
  onError?: EventErrorHandler;
}

/** Options shared by the atomic file writers. */
export interface AtomicWriteOptions {
  /** Mode for the new file. Defaults to 0600. */
  mode?: number;
}
