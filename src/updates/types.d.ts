import type { InstallResult, InstallStep } from '#cli/types.d.ts';
import type { CommandResult, RunOptions } from '#core/types.d.ts';

import type { PACKAGE_MANAGERS } from './constants.mjs';

export type PackageManager = (typeof PACKAGE_MANAGERS)[number];

export type UpdateKind = 'agent' | 'system' | 'vespiary';

/** `current`, `outdated`, `missing`, or `unknown` when no latest is known. */
export type UpdateState = 'current' | 'outdated' | 'missing' | 'unknown';

/**
 * How it was installed: an npm prefix, a vendor's native installer, a system
 * package, the container image, a git checkout, or something else.
 */
export type InstallKind =
  | 'npm'
  | 'native'
  | 'package'
  | 'image'
  | 'checkout'
  | 'other'
  | 'none';

/** One component of a node and how to update it. */
export interface UpdateItem {
  /** `agent:claude`, `system:git`, `vespiary`. */
  id: string;
  kind: UpdateKind;
  label: string;
  installed: string | null;
  latest: string | null;
  /** Where `latest` came from, e.g. `npm @openai/codex` or `apt`. */
  source: string | null;
  state: UpdateState;
  install: InstallKind;
  path: string | null;
  /** True when the daemon itself may apply it (an owned npm prefix). */
  applicable: boolean;
  /** What to run by hand instead, when the daemon may not. */
  command: string | null;
  note: string | null;
  /** Vespiary only: a newer version is on disk than the one running. */
  restartPending?: boolean;
}

export interface LatestVersion {
  version: string | null;
  at: number;
  /** For a prerelease's line: the latest release, beside the newest of both. */
  stable?: string | null;
  error?: string;
  /**
   * The source asked not to be asked again before this time (GitHub's rate
   * limit): not even a forced check asks it sooner.
   */
  retryAt?: number;
}

/** What a lookup found: a version, or null when there is none yet. */
export interface LatestLookup {
  version: string | null;
  stable?: string | null;
  retryAt?: number;
}

/** A JSON answer with its status and the rate limit headers kept. */
export interface JsonResponse {
  status: number;
  /** Lower-case names: `retry-after`, `x-ratelimit-remaining`, `-reset`. */
  headers: Record<string, string>;
  /** The decoded body, or null when it was not JSON. */
  body: unknown;
}

/** The latest versions this node looked up, by source key. */
export type LatestCache = Record<string, LatestVersion>;

export type ApplyMode = 'now' | 'after-drain';

export type RequestState = 'queued' | 'draining' | 'waiting' | 'running';

/** An update the owner asked for, until the node reports its outcome. */
export interface UpdateRequest {
  id: string;
  nodeId: string;
  target: string;
  /** An exact version, or `latest` when none was known. */
  version: string;
  mode: ApplyMode;
  requestedBy: string;
  requestedAt: number;
  /** Whether the request drained the node (and so undrains it after). */
  drained: boolean;
  state: RequestState;
  /** Why it waits, e.g. `2 job(s) use claude`. */
  detail?: string | null;
  /**
   * Set on the copies the API and the sync hand out, never stored: the owner
   * cancelled it and the process running it has yet to let go.
   */
  cancelling?: boolean;
}

export interface ApplyResult {
  requestId: string;
  target: string;
  ok: boolean;
  from: string | null;
  to: string | null;
  at: number;
  error?: string;
  note?: string;
}

/** What a node knows about its own components. */
export interface NodeReport {
  nodeId: string;
  checkedAt: number;
  latestCheckedAt: number | null;
  items: UpdateItem[];
  last: ApplyResult | null;
}

/** The system the updates module inspects and changes; tests stand in. */
export interface UpdatesDeps {
  env: NodeJS.ProcessEnv;
  execPath: string;
  /** The folder of Vespiary's own package.json. */
  packageRoot: string;
  /** The version this daemon runs. */
  runningVersion: string;
  fetchJson(url: string): Promise<unknown>;
  /** A GET that answers with any status, for sources with a rate limit. */
  fetchResponse(url: string): Promise<JsonResponse>;
  run(
    command: string,
    args: string[],
    options?: RunOptions
  ): Promise<CommandResult>;
  which(name: string, env: NodeJS.ProcessEnv): Promise<string | null>;
  realpath(path: string): Promise<string>;
  writable(path: string): Promise<boolean>;
  exists(path: string): Promise<boolean>;
  readText(path: string): Promise<string>;
  install(step: InstallStep, env: NodeJS.ProcessEnv): Promise<InstallResult>;
}

export interface InspectContext {
  deps: UpdatesDeps;
  /** The `providers` settings section, for each CLI's command and env. */
  providers: Record<string, any>;
  /** The data folder, to tell a system service from a user one. */
  home: string;
  latest: LatestCache;
}

/** One scan: the context, its time, and whether to skip the cache. */
export interface ScanContext extends InspectContext {
  now: number;
  force: boolean;
}
