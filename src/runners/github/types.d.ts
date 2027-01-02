import type { z } from 'zod';

import type { githubInstallSchema } from '../manifest.mjs';
import type { PoolStatus, UnitState } from '../types.d.ts';
import type { credentialSchema, githubOptions } from './options.mjs';

export type GithubOptions = z.output<typeof githubOptions>;
export type GithubCredential = z.output<typeof credentialSchema>;
/** The GitHub part of an install: its slots, Docker mode, arch and limits. */
export type GithubInstall = z.output<typeof githubInstallSchema>;

export interface GithubScope {
  kind: 'org' | 'repo';
  owner: string;
  repo: string | null;
  /** `/orgs/<org>` or `/repos/<owner>/<repo>`. */
  base: string;
}

/** A runner as GitHub lists it. */
export interface GithubRunner {
  id: number;
  name: string;
  status: string;
  busy: boolean;
  version?: string | null;
  labels: string[];
}

/** What a JIT mint returns: the runner and its single-use config. */
export interface JitConfig {
  runner: GithubRunner;
  encoded: string;
}

/** A GitHub API answer, for the client's callers. */
export interface ApiResponse {
  status: number;
  headers: Headers;
  body: any;
}

export type FetchFn = typeof fetch;

/** How the registrar reaches GitHub; tests swap the base URL and fetch. */
export interface GithubDeps {
  fetch: FetchFn;
  apiUrl: string;
  /** github.com, for the outbound check; tests point it elsewhere. */
  webUrl?: string;
  now(): number;
  /** Hosts a runner archive may come from. */
  downloadHosts?: readonly string[];
}

/** One job hook event, as the hook wrote it: untrusted. */
export interface HookEvent {
  phase: 'started' | 'completed';
  at: number;
  repo: string | null;
  workflow: string | null;
  runId: number | null;
  jobId: string | null;
  attempt: number | null;
}

/** The job a slot runs, or last ran. */
export interface SlotJob {
  repo: string | null;
  workflow: string | null;
  runId: number | null;
  url: string | null;
  startedAt: number;
  endedAt?: number | null;
  /** `succeeded`, `failed`, `cancelled` or `running`. */
  result?: string;
  /** Set when Vespiary ended it: `timeout`, `stop` or `rm`. */
  cancelledBy?: string | null;
}

/** What the reconciler keeps per GitHub slot in its status. */
export interface GithubSlotStatus {
  state: string;
  activeState?: string;
  runnerName?: string | null;
  registrationId?: number | null;
  startedAt?: number | null;
  job?: SlotJob | null;
  memoryBytes?: number | null;
  exitCode?: number | null;
  fastExits?: number;
  backoffUntil?: number | null;
  deregisteredAt?: number | null;
  outOfService?: string | null;
  cleanupRetryAt?: number | null;
  cleanupAttempts?: number;
  /** Legacy cutoff, removed when retrying or clearing a fault. */
  cleanupAfter?: number;
  /** The root receipt present when a cleanup-only start was dispatched. */
  cleanupBefore?: string | null;
  github?: { status: string; busy: boolean } | null;
  idleSince?: number | null;
  /** When the daemon first saw this runner's `Runner.Worker`. */
  workerSince?: number | null;
  lastError?: string | null;
}

/** The node-local pieces the GitHub reconciler reads; tests swap them. */
export interface GithubHostDeps {
  /** Free bytes on the filesystem of a path. */
  diskFree(path: string): Promise<number | null>;
  /** Whether a slot's unit runs a `Runner.Worker`, so a job. */
  workerAlive(slot: number): Promise<boolean>;
  /** The memory a slot's unit uses, in bytes. */
  memoryOf(slot: number): Promise<number | null>;
  /** Makes sure the verified runner is in the cache; returns its version. */
  ensureRunner(input: {
    root: string;
    client: GithubClient;
    scope: GithubScope;
    arch: string;
  }): Promise<string>;
  /**
   * Puts an archive the primary listed into the cache; a satellite has no
   * GitHub credential to list it with. Returns the version.
   */
  installRunner?(root: string, download: RunnerDownload): Promise<string>;
}

/** A runner archive as GitHub lists it, with its checksum. */
export interface RunnerDownload {
  url: string;
  filename: string;
  sha256: string;
  version: string;
}

/** What root's cleanup recorded after a slot's last job. */
export interface CleanupRecord {
  ok: boolean;
  at: number;
  detail: string;
  receipt?: string;
}

/** A persistent runner's registration inputs for `config.sh`. */
export interface PersistentStart {
  url: string;
  token: string;
  name: string;
  labels: string[];
  group: string;
  workFolder: string;
}

/**
 * One start of a slot: its single-use JIT config or a persistent runner's
 * registration, and the pool's limits (the install's when unset).
 */
export interface CiStart {
  cleanupOnly?: true;
  jitConfig?: string;
  persistent?: PersistentStart;
  memory?: string | null;
  cpu?: string | null;
}

/**
 * Where a GitHub pool's slots run: this node's systemd and files, or a
 * satellite's, asked over its tunnel. The pass reads and drives slots only
 * through it.
 */
export interface CiHost {
  /** The install: its slots, architecture and default limits. */
  install: GithubInstall;
  /** The units of some slots, by slot. */
  units(slots: number[]): Promise<Map<number, UnitState>>;
  /** Free bytes on the runners' filesystem. */
  diskFree(): Promise<number | null>;
  /** A slot's job hook events since the last pass. */
  events(slot: number): Promise<HookEvent[]>;
  /** What the slot's last cleanup recorded. */
  cleanup(slot: number): Promise<CleanupRecord | null>;
  workerAlive(slot: number): Promise<boolean>;
  memoryOf(slot: number): Promise<number | null>;
  /**
   * Keeps the newest verified runner in the cache; null while a satellite
   * is still fetching it.
   */
  ensureRunner(
    client: GithubClient,
    scope: GithubScope
  ): Promise<string | null>;
  /** Starts the unit and returns the prior receipt identity for a retry. */
  start(slot: number, start: CiStart): Promise<string | null | undefined>;
  /** Stops a slot's unit; root cleans it. */
  stop(slot: number): Promise<void>;
  /**
   * Whether what this pass saw still counts: false once a satellite's tunnel
   * dropped or moved to another member, whose pass records instead.
   */
  current?(): boolean;
}

export interface GithubClient {
  request(
    method: string,
    path: string,
    options?: { body?: unknown; etag?: string | null; need?: string }
  ): Promise<ApiResponse>;
}

/** Additional observations persisted by a GitHub reconciliation pass.
 * A newly created pool or an offline node may not have reported them yet.
 */
export interface GithubPoolStatus extends PoolStatus {
  /** Clock time in milliseconds before which no new API call should be made. */
  backoffUntil?: number | null;
  /** Conditions still outstanding at the end of the previous pass. */
  problems?: string[];
  /** Release metadata from the most recent successful lookup. */
  runner?: { deprecatesAt?: number | null };
}
