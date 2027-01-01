import type { InstallResult, InstallStep } from '#cli/types.d.ts';
import type { CommandResult, RunOptions } from '#core/types.d.ts';

import type { Advisory, AdvisoryStatus } from './advisories/types.d.ts';
import type { PACKAGE_MANAGERS } from './constants.mjs';

export type PackageManager = (typeof PACKAGE_MANAGERS)[number];

export type UpdateKind = 'agent' | 'system' | 'vespiary';

/** `current`, `outdated`, `missing`, `waiting` for packaging, or `unknown`. */
export type UpdateState =
  | 'current'
  | 'outdated'
  | 'waiting'
  | 'missing'
  | 'unknown';

/**
 * How it was installed: an npm prefix, a vendor's native installer, a system
 * package, a nodejs.org tarball, the container image, a git checkout, or
 * something else.
 */
export type InstallKind =
  | 'npm'
  | 'native'
  | 'package'
  | 'tarball'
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
  /**
   * True when the daemon may apply it: an agent CLI in a prefix it owns, or
   * Node.js from a nodejs.org release folder, through the root helper.
   */
  applicable: boolean;
  /** What to run by hand instead, when the daemon may not. */
  command: string | null;
  docsUrl?: string;
  note: string | null;
  /**
   * Vespiary and Node.js only: a newer version is on disk than the one
   * running.
   */
  restartPending?: boolean;
  /** Known advisories of the installed version, when it was looked up. */
  advisories?: Advisory[];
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

/** `approval` while a system package upgrade waits for its approval. */
export type RequestState =
  | 'approval'
  | 'queued'
  | 'draining'
  | 'waiting'
  | 'running';

/** An allowlisted package apt has a newer candidate for. */
export interface SystemPackage {
  name: string;
  installed: string;
  candidate: string;
}

/** What the root helper did on its last run, from its result file. */
export interface SystemRun {
  /** The request it ran, null when it could not read one. */
  id: string | null;
  ok: boolean;
  startedAt: number;
  finishedAt: number;
  packages: { name: string; from: string; to: string }[];
  /** Requested packages that were not installed. */
  skipped: string[];
  error?: string;
}

/**
 * Whether the root helper can upgrade this node's packages: `installed`,
 * `missing` (never installed), `mismatch` (installed for another data folder
 * or user), or `unsupported` (not apt, or a container).
 */
export type HelperState = 'installed' | 'missing' | 'mismatch' | 'unsupported';

/** A node's system packages as far as the root helper goes. */
export interface SystemUpdates {
  helper: HelperState;
  /** Allowlisted packages with a newer candidate. */
  packages: SystemPackage[];
  lastRun: SystemRun | null;
  /** The command that installs the helper for this node's user and data
   * folder, unless unsupported. */
  install?: string;
}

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
  /** A system package upgrade: the packages as they were when asked for. */
  packages?: SystemPackage[];
  /** A system package upgrade: the approval it waits for or got. */
  approval?: { id: string; ref: string } | null;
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
  /** Absent from a node older than the root helper. */
  system?: SystemUpdates;
  /** Absent from a node older than the advisory lookup. */
  advisories?: AdvisoryStatus;
}

/** The system the updates module inspects and changes; tests stand in. */
export interface UpdatesDeps {
  env: NodeJS.ProcessEnv;
  execPath: string;
  /** What started this process, as given: a restart runs the same. */
  argv0: string;
  /** The folder of Vespiary's own package.json. */
  packageRoot: string;
  /** The version this daemon runs. */
  runningVersion: string;
  /** The Node.js version this daemon runs on, null when unknown. */
  runningNode: string | null;
  /** The daemon's user id, null where there is none (Windows). */
  uid: number | null;
  /** The daemon's user name, null where there is none. */
  user: string | null;
  fetchJson(url: string): Promise<unknown>;
  /** A GET that answers with any status, for sources with a rate limit. */
  fetchResponse(url: string): Promise<JsonResponse>;
  /** A JSON POST with no credentials, for OSV's batch query. */
  postJson(url: string, body: unknown): Promise<unknown>;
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
  listDir(path: string): Promise<string[]>;
  /** Writes a file only the daemon's user may read, atomically. */
  writePrivate(path: string, text: string): Promise<void>;
  /** Removes a file, when it is there. */
  removeFile(path: string): Promise<void>;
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

/** The public keys that build provenance is checked against, as PEM. */
export type SigstoreKeys = {
  /** Fulcio's intermediate certificate, which signs those of workflows */
  ca: string;
  /** The key of the Rekor transparency log */
  log: string;
};
