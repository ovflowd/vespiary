import type { BootstrapConfig } from '#config/types.d.ts';
import type { createEventBus } from '#core/events.mjs';
import type { createPaths } from '#core/paths.mjs';
import type { VespiaryEvent } from '#core/types.d.ts';
import type { createExecutor, ExecutorOptions } from '#executor/executor.mjs';
import type { QueueOptions, Services } from '#services/types.d.ts';
import type { DEFAULT_INTERVALS } from '#src/daemon.mjs';
import type { Daemon, Module, ModuleContext } from '#src/types.d.ts';
import type { Store } from '#store/types.d.ts';

export interface ManualClock {
  now(): number;
  /** Moves the clock forward by `ms` and returns the new time. */
  advance(ms: number): number;
  set(ms: number): void;
}

export interface WaitOptions {
  /** Named in the timeout error. */
  what?: string;
  timeoutMs?: number;
  intervalMs?: number;
}

export type StoreDriver = 'sqlite' | 'postgres';

export interface TestStore extends AsyncDisposable {
  store: Store;
  /** The SQLite database file, null for postgres. */
  path: string | null;
  /** Closes the store and drops its file or schema; the same as disposing. */
  cleanup(): Promise<void>;
}

export interface TestStoreOptions {
  /** Run the migrations (default true). */
  migrate?: boolean;
}

export interface TestServicesOptions {
  log?: import('pino').Logger;
  migrate?: boolean;
  driver?: StoreDriver;
  nodeId?: string;
  issueProvider?: import('#services/issues/types.d.ts').IssueProviderFactory;
  queue?: QueueOptions;
  approvals?: { pollMs?: number };
}

export interface TestServices extends AsyncDisposable {
  services: Services;
  store: Store;
  /** The SQLite database file, null for postgres. */
  storePath: string | null;
  clock: ManualClock;
  events: ReturnType<typeof createEventBus>;
  /** Every event published so far, oldest first. */
  recorded: VespiaryEvent[];
  paths: ReturnType<typeof createPaths>;
  nodeId: string;
  /** The recorded events of one type, oldest first. */
  eventsOf(type: string): VespiaryEvent[];
  /** Closes the store and deletes the temp home; the same as disposing. */
  cleanup(): Promise<void>;
}

export interface AdminRequestInit {
  method?: string;
  headers?: Record<string, string>;
  /** A non-string body is sent as JSON. */
  body?: unknown;
}

export interface TestDaemon extends AsyncDisposable {
  /** `http://127.0.0.1:<random port>`. */
  url: string;
  /** Unix socket path (admin role). */
  socket: string;
  home: string;
  daemon: Daemon;
  services: Services;
  /** A request over the unix socket. */
  adminFetch(path: string, init?: AdminRequestInit): Promise<Response>;
  /** A request over TCP, optionally with a bearer token. */
  httpFetch(
    path: string,
    init?: RequestInit & { token?: string }
  ): Promise<Response>;
  /** Stops the daemon and deletes the temp home; the same as disposing. */
  stop(): Promise<void>;
}

export interface TestDaemonOptions {
  nodeId?: string;
  hostname?: () => string;
  log?: import('pino').Logger;
  env?: Record<string, string>;
  modules?: Module[];
  seed?: BootstrapConfig['seed'];
  /** What the node shares, as its own config would say. */
  files?: BootstrapConfig['files'];
  intervals?: Partial<typeof DEFAULT_INTERVALS>;
  queue?: QueueOptions;
}

export interface ExecutorHarnessOptions {
  /** Use the Git jail fixture for a launcher running as an agent user. */
  isolated?: boolean;
  /** Extra environment for the fake agent. */
  agentEnv?: Record<string, string>;
  maxConcurrentJobs?: number;
}

export interface ExecutorHarness extends TestServices {
  ctx: ModuleContext;
  /** Creates an executor with fast test timings, launching the wrapper detached. */
  executor(
    overrides?: Partial<ExecutorOptions>
  ): ReturnType<typeof createExecutor>;
  /** The file of Claude stream-json lines the fake agent prints. */
  linesFile: string;
  /** Replaces the fake agent's extra environment. */
  agentEnv(env: Record<string, string>): Promise<void>;
  /** Deletes `dir` on cleanup. */
  track(dir: string): void;
}

export interface WebFile {
  /** Path relative to web/, with forward slashes. */
  file: string;
  text: string;
}

export interface ApiCall {
  /** Path relative to web/. */
  file: string;
  line: number;
  /** HTTP method. */
  method: string;
  /** Path under /api/v1, template expressions replaced by `x`, query string removed. */
  path: string;
  /** The literal as written. */
  raw: string;
}

export interface DynamicApiCall {
  file: string;
  line: number;
  snippet: string;
}

export interface StringLiteral {
  /** The literal's value, `${…}` expressions replaced by `x`. */
  value: string;
  /** The literal as written, quotes included. */
  raw: string;
}

/** A make-believe host for root's reset scripts (`createSlotHost`). */
export interface SlotHost {
  /** Writes a file only root can change, and gives its path. */
  onlyRoot(name: string, text: string): string;
  /**
   * What a process of the slot does before each of root's commands. `LOOKED`
   * is set once root has looked at the slot's directories.
   */
  survivor(act: string): void;
  /** Opens every directory again, so that the scratch one can go. */
  open(): void;
  /**
   * Runs a script; `calls` has each command that works on files, after who
   * ran it: `root` or `user`.
   */
  run(
    script: string,
    args: string[]
  ): { status: number | null; stdout: string; stderr: string; calls: string[] };
}

/** How `runRootScript`'s shims behave. */
export interface RootScriptOptions {
  /** A scratch directory for the shims, the markers and `stat`'s log. */
  dir: string;
  /** The uid `id` answers for every user; this user's by default. */
  writer?: string;
  /** A directory the writer swaps for a link to another before root's check. */
  swapDir?: { dir: string; to: string };
  /**
   * A file the writer swaps right after root checked it: for a FIFO
   * (`to: 'fifo'`) or a link to `to`.
   */
  swapFile?: { name: string; to: string };
  /** A file the writer, holding it open, grows right after root checked it. */
  growFile?: { name: string; bytes: number };
  env?: Record<string, string>;
}

/**
 * What becomes of a request. The server gets it and the answer is lost, with the connection ('cut') or without a word
 * ('silence'); it gets it only half a second after the connection was lost ('late'); or it never does ('drop').
 */
export type PgFate = 'cut' | 'silence' | 'late' | 'drop';

/** A way to PostgreSQL that a test can break. */
export interface PgProxy extends AsyncDisposable {
  /** The database's URL through this proxy. */
  url: string;
  /** Ends every open connection. */
  cut(): void;
  /** Once a new connection was refused or answered with an error. */
  turnedAway: Promise<void>;
  /** Ends every connection and takes no new one. */
  refuse(): void;
  /** Loses what is sent from now on, without telling either end. */
  silence(): void;
  /** Serves new connections again. Those that went silent stay so. */
  restore(): void;
  /** Ends every connection, and each new one, with an error of the server. */
  fail(error: { code: string; message: string; detail?: string }): void;
  /** Breaks the connection of the next request with this text. */
  breakAt(text: string, fate: PgFate): void;
  /** The first bytes of each connection, as text. */
  startups(): string[];
}
