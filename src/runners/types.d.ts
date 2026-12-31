import type { z } from 'zod';

import type { TunnelOp } from '#cluster/types.d.ts';
import type { Settings } from '#config/types.d.ts';
import type { Services } from '#services/types.d.ts';
import type { ModuleContext } from '#src/types.d.ts';

import type { codexManifestSchema } from './codex/manifest.mjs';
import type { DESIRED_STATES, RUNNER_ACTIONS } from './constants.mjs';
import type { GithubDeps, GithubHostDeps } from './github/types.d.ts';
import type { manifestSchema } from './manifest.mjs';

export type DesiredState = (typeof DESIRED_STATES)[number];
export type RunnerAction = (typeof RUNNER_ACTIONS)[number];
export type RunnerManifest = z.output<typeof manifestSchema>;
export type CodexManifest = z.output<typeof codexManifestSchema>;
export type RunnersSettings = Settings['runners'];

/** What the reconciler last saw of a pool's vendor orchestrator. */
export interface PoolStatus {
  /**
   * `not-installed`, `stopped`, `starting`, `running`, `degraded` (up but not
   * connected), `draining`, `drained`, `failed`, `down` or `unknown`.
   */
  state: string;
  /** Somebody started it, and no look since says that it is stopped. */
  doubted?: boolean;
  /** A restore kept its credential: nothing uses it until it is started. */
  held?: boolean;
  unit?: string;
  activeState?: string;
  busy?: number;
  connected?: boolean | null;
  /** Untrusted text from the vendor process: shown to admins only. */
  lastError?: string | null;
  version?: string | null;
  /** First unhealthy observation in clock milliseconds, cleared when the provider recovers. */
  downSince?: number | null;
  appliedRestart?: number;
  /** When the reconciler last started the orchestrator. */
  startedAt?: number | null;
  installed?: number;
  detail?: string;
  /** GitHub: this pool's registrations still on GitHub, when known. */
  registrations?: number | null;
}

/** What the reconciler last saw of one slot. */
export interface SlotStatus {
  /** `idle`, `busy`, `starting`, `stopping`, `failed` or `disabled`. */
  state: string;
  activeState?: string;
  activeSince?: number | null;
  runnerId?: string | null;
  sessions?: number;
  /** The slot's own health port answered. */
  healthy?: boolean;
  /** Codex: what the server's `--json` status said, null when it says none. */
  connected?: boolean | null;
  /** Codex: whether a sign-in into its CODEX_HOME was seen to succeed. */
  signedIn?: boolean | null;
  signedInAt?: number | null;
  /** Codex: why the last sign-in failed, in Vespiary's words. */
  loginError?: string | null;
  /** Codex: the name paired devices see; untrusted, admins only. */
  serverName?: string | null;
  /** Codex: when the reconciler last started the server. */
  startedAt?: number | null;
  /** Codex: why the server stopped, untrusted, admins only. */
  lastError?: string | null;
  /** Codex: signed in again while running; a restart picks the login up. */
  needsRestart?: boolean;
  /** Codex: why the instance cannot run yet, such as a reset in progress. */
  detail?: string;
}

export interface RunnerPool {
  id: string;
  nodeId: string;
  kind: string;
  name: string;
  desired: DesiredState;
  instances: number;
  label: string | null;
  mcpEnabled: boolean;
  options: Record<string, unknown>;
  hasSecret: boolean;
  secretVersion: number;
  restartGeneration: number;
  status: PoolStatus;
  observedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RunnerSlot {
  poolId: string;
  n: number;
  desired: DesiredState;
  status: SlotStatus;
  tokenId: string | null;
  observedAt: number | null;
}

export interface RunnerMessage {
  id: string;
  poolId: string;
  from: string;
  to: string | null;
  text: string;
  createdAt: number;
}

/** The state of one systemd unit, as `systemctl show` reports it. */
export interface UnitState {
  activeState: string;
  subState: string;
  mainPid: number;
  result: string;
  /** The main process's exit status, once it exited. */
  exitStatus?: number | null;
}

/**
 * The tunnels this node holds to satellites, as the reconciler uses them:
 * a primary's hub, null on a satellite. Tests swap in a fake.
 */
export interface RunnerTunnel {
  connected(nodeId: string): boolean;
  /** Since when a node's tunnel is up here: which connection it is. */
  info?(nodeId: string): { since: number | null };
  call(
    nodeId: string,
    op: TunnelOp,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number }
  ): Promise<any>;
}

/** How the reconciler drives systemd; tests swap in a fake. */
export interface UnitDriver {
  show(units: string[]): Promise<Map<string, UnitState>>;
  start(unit: string): Promise<void>;
  /** Starts a oneshot and waits until it has run. */
  run(unit: string, timeoutMs: number): Promise<void>;
  stop(unit: string): Promise<void>;
  restart(unit: string): Promise<void>;
  resetFailed(unit: string): Promise<void>;
  /** `systemctl set-property --runtime`: limits for one start. */
  setProperties?(unit: string, properties: string[]): Promise<void>;
}

/** A `/healthz` answer: the vendor's fields, all optional. */
export interface HealthBody {
  status?: string;
  runner_id?: string;
  active_sessions?: number;
  connected?: boolean;
  last_error?: string | null;
  last_poll_age_ms?: number | null;
  queue_counts?: Record<string, number>;
  version?: string;
}

export interface Probe {
  ok: boolean;
  body: HealthBody | null;
  error: string | null;
}

export type ProbeFn = (port: number) => Promise<Probe>;

/** Files the reconciler writes for the slot users and the orchestrator. */
export interface RunnerFiles {
  write(path: string, content: string, mode: number): Promise<boolean>;
  remove(path: string): Promise<void>;
  /** Empties a file of the daemon's in a directory only root changes. */
  clear(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

/** One step of `vespiary install runners`. */
export type InstallStep =
  | { kind: 'run'; argv: string[]; why: string }
  | { kind: 'write'; path: string; mode: number; content: string }
  | { kind: 'dir'; path: string; mode: number; owner: string; group: string }
  | { kind: 'line'; path: string; line: string };

export interface InstallOptions {
  instances: number;
  root: string;
  vespiaryHome: string;
  vespiaryUser: string;
  healthPort: number;
  daemonPort: number;
  firstUid: number;
  memoryMax: string;
  cpuQuota: string;
  binary: string;
  kinds: string[];
}

/** What a runner kind adds: its flags, options and how its pools behave. */
export interface RunnerKind {
  id: string;
  /** The provider whose CLI it runs, or null for a standalone kind. */
  provider: string | null;
  experimental: boolean;
  /**
   * `orchestrated`: a vendor orchestrator hands sessions to slots (Claude).
   * `standalone`: each slot is one long-running server of its own (Codex).
   */
  shape: 'orchestrated' | 'standalone';
  /**
   * The manifest its install writes: `shared`, the one `vespiary install
   * runners` keeps for every kind it installs (`runners.manifest`), or
   * `own`, one of the kind's own (Codex: `--kind codex`,
   * `runners.codex.manifest`).
   */
  manifest: 'shared' | 'own';
  /**
   * Whether its pools may run on a satellite, driven by the primary over
   * the satellite's tunnel. Kinds without it run on the primary and members.
   */
  satellites?: boolean;
  /** What a pool that is down stops serving, for its alert. */
  serves: string;
  /** Whether `runner.down` repeats while a pool stays down. */
  repeatAlerts: boolean;
  minVersion: string;
  title: string;
  options: z.ZodType<Record<string, unknown>>;
  /** Whether its sessions may get Vespiary's MCP server. */
  mcp: boolean;
  /** What one slot is called: `slot`, `instance`, `runner`. */
  unit: string;
  /** What runs in a slot, singular: `session`, `workflow job`. */
  work: string;
  /** Slot states that hold live work. */
  liveStates: readonly string[];
  /**
   * The actions that end live work; `restart` also stands for a start of a
   * failed pool, which restarts everything it runs.
   */
  endingActions: readonly RunnerAction[];
  /** What the restart action is called for its pools. */
  restartLabel: string;
  /** Whether running pools pick changed options up only on a restart. */
  restartForOptions: boolean;
  /** Whether its logs are per slot only, with no pool-wide log. */
  slotLogsOnly: boolean;
  /**
   * What its pool secret is, and whether a running pool reads a new one
   * only when it restarts (Claude's orchestrator) instead of each time it
   * uses it (GitHub's registrations); null when it takes none.
   */
  secret: { label: string; readAtStart: boolean } | null;
  /** How its units sign in instead, when it takes no secret. */
  signIn?: string;
  /**
   * What removing a pool does, for the confirmation; the CLI and the
   * dashboard say what happens to a stored secret.
   */
  removal: string;
  /** What a shrink does to the slots it drops, or null when nothing. */
  shrinkResets: string | null;
  /** Problems raised once and cleared once: `<alert>.<problem>`. */
  problems?: { alert: string; noun: string; texts: Record<string, string> };
  /**
   * What ending live work does, for refusals and confirmations; `{n}` is
   * how many slots hold it.
   */
  ending: string;
  /** Why the runner settings keep its pools off, or null. */
  disabled?(settings: RunnersSettings): string | null;
  /** What its options loosen, for the pool's warnings. */
  warnings?(options: Record<string, unknown>): string[];
  /** Resolves what a pool's new fields refer to (a git account). */
  resolveInput?<T extends { options?: Record<string, unknown> }>(
    services: Pick<Services, 'git'>,
    kind: string,
    input: T
  ): Promise<T>;
  /** What a pool's detail adds, read on its node. */
  details?(
    ctx: ModuleContext,
    pool: RunnerPool
  ): Promise<Record<string, unknown>>;
  /** The vendor orchestrator's flags, for kinds that have one. */
  orchestratorArgs?(input: KindArgsInput): string[];
  /** One slot's flags, for kinds whose slots the vendor starts. */
  slotArgs?(input: KindArgsInput & { slot: number }): string[];
  /** Checks a secret before it is stored; throws `E_INVALID`. */
  checkSecret?(secret: string): void;
  /**
   * Refuses a change of options its pool cannot take now (GitHub: another
   * scope or group while runners are registered under the old one).
   */
  checkChange?(pool: RunnerPool, options: Record<string, unknown>): void;
}

export interface KindArgsInput {
  pool: RunnerPool;
  manifest: RunnerManifest;
  options: Record<string, any>;
}

/** What the reconciler drives: systemd, probes, files and the manifest. */
export interface ReconcilerDeps {
  driver: UnitDriver;
  probe: ProbeFn;
  files: RunnerFiles;
  readManifest(path: string): Promise<RunnerManifest | null>;
  readCodexManifest(path: string): Promise<CodexManifest | null>;
  /** How GitHub Actions pools reach GitHub. */
  github: GithubDeps;
  /** What GitHub Actions pools read from this host. */
  host: GithubHostDeps;
  /** The tunnels to satellites whose GitHub pools this node drives. */
  tunnel?: (ctx: ModuleContext) => RunnerTunnel | null;
}

/**
 * How a check of `vespiary runners doctor` went. `info`: a part no pool on
 * this node needs is missing; `warn`: a stopped pool needs it.
 */
export type DoctorStatus = 'ok' | 'info' | 'warn' | 'fail';

/** One line of `vespiary runners doctor`. */
export interface DoctorCheck {
  name: string;
  /** False only for a failure. */
  ok: boolean;
  detail: string;
  /** Set by the doctor's answer; without it, `ok` says pass or fail. */
  status?: DoctorStatus;
  /**
   * Found outdated or unsafe, not missing: at least a warning whatever the
   * pools. Grading drops it.
   */
  stale?: boolean;
}

export interface DoctorOptions {
  /** GitHub and the host, for GitHub Actions pools. */
  github?: GithubDeps;
  host?: GithubHostDeps;
  systemdDir?: string;
  polkitRule?: string;
  probe: ProbeFn;
  systemdVersion?: () => Promise<number | null>;
  polkitRules?: () => Promise<boolean | null>;
  bindRules?: () => Promise<boolean | null>;
}
