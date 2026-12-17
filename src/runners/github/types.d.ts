import type { z } from 'zod';

import type { credentialSchema, githubOptions } from './options.mjs';

export type GithubOptions = z.output<typeof githubOptions>;
export type GithubCredential = z.output<typeof credentialSchema>;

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
}

export interface GithubClient {
  request(
    method: string,
    path: string,
    options?: { body?: unknown; etag?: string | null; need?: string }
  ): Promise<ApiResponse>;
}
