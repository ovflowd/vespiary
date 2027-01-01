import type { DoctorState, PanePrompt, Tmux } from './tmux/types.d.ts';
export type { DoctorState, PanePrompt, Tmux };
export type { PaneState, PaneView, Presence } from './tmux/types.d.ts';
export type { TmuxProbe, TmuxRunner } from './tmux/types.d.ts';
import type { ChildProcess } from 'node:child_process';

import type { Settings } from '#config/types.d.ts';
import type {
  AccountCredential,
  BuildOptions,
  Invocation,
  ObservedWindow,
  ProviderAdapter,
  SetupScreen,
  UsageEntry,
  UsageLimit,
} from '#providers/types.d.ts';
import type { Approval, Services } from '#services/types.d.ts';
import type { ModuleContext } from '#src/types.d.ts';

import type { UnstickState } from './leftover-types.d.ts';
import type { WakeMessage } from './message-queue.mjs';

/** One configured orchestrator: its own provider, account and switch. */
export interface OrchestratorSpec {
  id: string;
  provider: Settings['orchestrator']['provider'];
  model: string | null;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  account: string | null;
  fallbacks?: Settings['orchestrator']['fallbacks'];
  accountFailover?: boolean;
  mode: SessionMode;
  enabled: boolean;
}

/** Where one orchestrator keeps its state, folder, token and tmux session. */
export interface OrchestratorIdentity {
  id: string;
  /** Its key-value namespace. */
  kv: string;
  /** Its working folder. */
  dir: string;
  /** Its token's scope and label. */
  scope: string;
  /** The actor its MCP calls are recorded as. */
  actor: string;
  tmuxSession: string;
}

/** What writing an orchestrator's instructions file named. */
export interface InstructionsRefresh {
  /** The orchestrator it was written for. */
  self: string;
  /** Every enabled orchestrator, this one included. */
  peers: string[];
  /** The instructions file, as the provider names it. */
  fileName: string;
  /** Whether the enabled orchestrators changed since the previous write. */
  teamChanged: boolean;
}

/** One orchestrator's token usage of a day (UTC). */
export interface UsageToday {
  day: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/** How a member of the coordination looks to the router. */
export interface MemberHealth {
  /** Enabled, running on this node and not stopped by hand. */
  eligible: boolean;
  /** Eligible, not paused on a usage limit and not failing to start. */
  healthy: boolean;
  limited: UsageLimited | null;
}

/** An orchestrator the coordinator routes work to. */
export interface CoordinatedMember {
  id: string;
  health: () => Promise<MemberHealth>;
}

/** The kinds of work the coordinator hands out. */
export type ClaimKind = 'request' | 'job';

export type OrchestratorState =
  | 'starting'
  | 'working'
  | 'idle'
  | 'stale'
  | 'nudge pending submit'
  | 'needs_login'
  | 'needs_setup'
  | 'stopped'
  | 'failed';

export type SessionMode = 'tmux' | 'headless';

export interface Session extends Omit<OrchestratorSpec, 'id' | 'enabled'> {
  accountId: string | null;
  /** The credential a lasting process got at its start, by fingerprint. */
  credential?: string | null;
  startedAt: number;
  reason: string;
  /** When the conversation in its terminal began, if known. */
  since?: number;
  /** A new conversation, not yet seen at work, that a start cannot continue. */
  unproven?: true;
  /** The model its provider's settings gave, when none was chosen. */
  defaultModel?: string;
  /** The level its provider's settings gave, when none was chosen. */
  defaultEffort?: OrchestratorSpec['effort'];
  /** Started with the PreToolUse gate, which only a new session can add or drop. */
  gated: boolean;
  staleHooks?: boolean;
}

/** What the last guard pass saw, for the status. */
export interface Observation {
  busy: boolean;
  dialog: boolean;
  /** A sign-in or first-run screen it waits on. */
  screen: SetupScreen | null;
  idleMs: number;
  pending: { requests: number; jobs: number; approvals: number };
}

export interface DecidedApproval {
  ref: string;
  state: string;
  summary: string;
}

export interface PendingWork {
  /** Open requests nobody replied to. */
  requests: {
    id: string;
    from?: string;
    revision?: number;
    title: string;
    ageMs?: number;
  }[];
  /** Finished jobs not acknowledged (ack_jobs). */
  jobs: { id: string; state: string; title: string }[];
  /** Decided approvals it asked for. */
  approvals: (Omit<DecidedApproval, 'at'> & {
    decision?: boolean;
    choice?: string;
    note?: string;
    workRef?: string;
  } & Pick<Approval, 'dismissed'>)[];
}

export type GuardSettings = Settings['orchestrator']['guard'];

export interface Wake {
  requests?: PendingWork['requests'];
  onReply?: () => Promise<void>;
  valid?: () => Promise<boolean>;
  onSubmit?: () => void;
  kind: 'nudge' | 'heartbeat' | 'usage' | 'queued' | 'direct';
  approvalRefs?: string[];
  messageKey?: string;
  recover?: string;
  /** Words to queue again should they have to be deleted from the prompt. */
  resend?: WakeMessage;
}

export interface GuardState extends UnstickState {
  doctor?: DoctorState;
  /** Pane fingerprint at the last snapshot. */
  signature: string | null;
  /** Last change made by the agent itself (or seen busy), not by our typing. */
  lastActivityAt: number;
  /** We typed without a fresh snapshot: the next change is ours. */
  selfTyped: boolean;
  deliveredAt: Record<string, number>;
  awaitingSince: number | null;
  lastBatchAt: number | null;
  waitingSince: Record<string, number>;
  recoveredKeys: string[];
  outstanding?: {
    kind: Wake['kind'];
    messageKey?: string;
    input: string;
    /** Waiting for the first readable echo, which can include soft wraps. */
    provisional?: boolean;
    /** The request expired while its verified input was visible. */
    obsolete?: boolean;
  };
  submission: {
    since: number;
    attempted: boolean;
    alerted: boolean;
    empty?: boolean;
  } | null;
  wakeReason: string | null;
  lastNudgeAt: number;
  lastHeartbeatAt: number;
  lastRestartAt: number;
  /** When this session continued an old conversation, 0 for a new one. */
  continuedAt: number;
  /** Unanswered response windows since the last activity. */
  nudgesInRow: number;
  /** Heartbeats since work was last flagged. */
  heartbeatsInRow: number;
  /** Nudges that listed each unacknowledged job. */
  jobNudges: Record<string, number>;
  /** Last time each alert key fired. */
  alerts: Record<string, number>;
  dialog: { signature: string; since: number } | null;
  /** The usage-limit pause going on, if any. */
  usageLimit: UsageLimitEpisode | null;
  /** The sign-in or first-run screen it has waited on since then, if any. */
  screen: { kind: SetupScreen; since: number; unconfirmed?: boolean } | null;
  /**
   * The select prompt the session waits on (what tells it apart, since when,
   * and whether the humans were told), if any.
   */
  prompt: { key: string; since: number; alerted: boolean } | null;
}

/** A pause of the orchestrator on its provider's usage limit. */
export interface UsageLimitEpisode extends UsageLimit {
  since: number;
  /** What the refused session ran on. Missing on older pauses. */
  login?: Pick<Session, 'provider' | 'accountId'>;
  /** When to try again, set once per refusal. Missing on older pauses. */
  retryAt?: number;
  /** The `retryAt` the guard already used, so it nudges once per refusal. */
  retriedFor: number | null;
  /** Ticks in a row it was seen busy: one could be the retry failing again. */
  busyTicks: number;
  /** Ticks in a row it was idle after the retry, without a new refusal. */
  answeredTicks?: number;
  /** Everyone was told, so everyone hears when it ends. */
  announced?: boolean;
}

/** The usage-limit pause as the status and the other modules see it. */
export interface UsageLimited extends UsageLimit {
  since: number;
}

/** What the guard sees of the session at one tick. */
export interface PaneObservation {
  ready?: boolean;
  stuckInput?: string;
  draft?: boolean;
  unreadable?: boolean;
  alive: boolean;
  busy: boolean;
  dialog: boolean;
  signature: string | null;
  /** A usage-limit notice as its newest reply (tmux) or last turn (headless). */
  limited?: UsageLimit | null;
  /** It used tokens since the last tick: a reply got through. */
  activity?: boolean;
  /** A sign-in or first-run screen it waits on (tmux only). */
  screen?: SetupScreen | null;
  /** Its sign-in screen can be a draft that reads like one. */
  unconfirmed?: boolean;
  /**
   * A select prompt it waits on, which only a human answers: the CLI's name
   * and the prompt (tmux only)
   */
  prompt?: (PanePrompt & { cli: string }) | null;
  /**
   * It waits to sign in, and a restart would pick up a login: a signed-in
   * account, or its own account's login written since it started.
   */
  accountReady?: boolean;
  /** Someone just signed that account in, so no earlier restart holds this one. */
  signedIn?: boolean;
  /** The account a session that waits to sign in runs on. */
  account?: { id: string; cli: string; label: string; authKind: string };
}

export type GuardAction =
  | {
      type: 'nudge';
      usageRetry?: number;
      recover?: string;
      text: string;
      jobIds: string[];
      approvalRefs: string[];
      requests?: PendingWork['requests'];
    }
  | { type: 'heartbeat'; text: string }
  | { type: 'restart'; reason: string }
  | {
      type: 'alert';
      details?: Record<string, unknown>;
      kind: string;
      level: 'info' | 'warn' | 'error';
      text: string;
      /** Sent to every channel whatever the progress level. */
      broadcast?: boolean;
    };

export type GuardStatus =
  | 'working'
  | 'idle'
  | 'stale'
  | 'nudge pending submit'
  | 'needs_login'
  | 'needs_setup'
  | 'stopped';

export interface GuardInput {
  now: number;
  state: GuardState;
  observation: PaneObservation;
  pending: PendingWork;
  settings: GuardSettings;
  /** A dialog open this long is reported to the humans. */
  dialogAlertMs: number;
}

export interface GuardResult {
  state: GuardState;
  status: GuardStatus;
  idleMs: number;
  pending: PendingWork;
  actions: GuardAction[];
}

export interface TurnResult {
  completed: boolean;
  exitCode: number | null;
  sessionId: string | null;
  usage: UsageEntry[];
  /** The turn's assistant text (for the pane view). */
  text: string;
  error: string | null;
  /** Whether the provider refused the login, if the turn failed. */
  signedOut: boolean;
  /** The usage windows the provider reported during the turn. */
  windows: ObservedWindow[];
  /** It ended while a command it started still ran, or held its output. */
  leftover: boolean;
}

export type Spawner = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    /** The process leads a group of its own, which stops as a whole. */
    detached: true;
    stdio: ['pipe', 'pipe', 'pipe'];
  }
) => ChildProcess;

export interface LastTurn {
  at: number;
  exitCode: number | null;
  error: string | null;
}

/** A headless session saved per provider. */
export interface SavedSession {
  id: string;
  accountId: string | null;
  /** When its conversation began, if known. */
  since?: number;
  /** The session's totals when its last turn ended (providers with `sessionUsage`). */
  usage?: UsageEntry[];
}

export interface TranscriptCursor {
  dir: string;
  /** Bytes already read, per file name. */
  offsets: Record<string, number>;
  /** Files whose cursor is inside an oversized line. */
  discards?: string[];
  /** Recent message ids: one message spans several lines. */
  seen: string[];
}

/** What a session or a turn needs before it starts. */
export interface Prepared {
  all: Settings;
  settings: Settings['orchestrator'];
  adapter: ProviderAdapter;
  account: (AccountCredential & { fingerprint: string | null }) | null;
  /** The key of each login in the account's home, by file. */
  logins: Record<string, string>;
  build: BuildOptions;
  envFor: (invocation: Invocation) => Record<string, string>;
}

export interface OrchestratorDeps {
  ctx: ModuleContext;
  tmux: Tmux;
  /** Which orchestrator this is (default `main`). */
  id?: string;
  /** Shares requests and jobs with the other orchestrators (default: alone). */
  coordinator?: import('./coordinator.mjs').Coordinator;
  getProvider?: (id: string) => ProviderAdapter;
  spawn?: Spawner;
  sleep?: (ms: number) => Promise<void>;
  /** 0: no timer (tests call `tick`). */
  tickMs?: number;
  probeAlertMs?: number;
  typeDelayMs?: number;
  wakeDebounceMs?: number;
  /** Base URL agents use for REST and MCP (default: from `listen`). */
  apiUrl?: string;
  nodePath?: string;
  launcherPath?: string;
  env?: NodeJS.ProcessEnv;
}

/** Who asked for a session change. */
export interface Actor {
  by: string;
}

/** The orchestrator's status as the API reports it. */
export interface OrchestratorStatus {
  doctor?: Omit<DoctorState, 'waiting' | 'episodeKeys'> | null;
  id: string;
  state: OrchestratorState;
  since: number;
  active: boolean;
  leader: boolean;
  node: string;
  enabled: boolean;
  stoppedManually: boolean;
  modeChange?: string;
  modelChange?: string;
  /** Set while it runs on a fallback for its configured provider. */
  failover?: { from: string; since: number; reason?: string };
  configured?: Omit<OrchestratorSpec, 'id' | 'enabled' | 'account'> & {
    account?: string | null;
  };
  provider: string;
  model: string | null;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  mode: SessionMode;
  session: Session | null;
  busy: boolean;
  dialog: boolean;
  /** The sign-in or first-run screen it waits on, if any. */
  screen: SetupScreen | null;
  idleSec: number;
  pending: Observation['pending'];
  wakeReason: string | null;
  lastNudgeAt: number | null;
  lastHeartbeatAt: number | null;
  lastRestartAt: number | null;
  nudgesInRow: number;
  /** Paused on the provider's usage limit since then, until the reset. */
  usageLimited: UsageLimited | null;
  /** The usage windows last seen for its account (or the CLI's own login). */
  usageWindows: ObservedWindow[];
  error: string | null;
  /** When the running headless turn started. */
  turnStartedAt?: number;
  /** How the last headless turn ended. */
  lastTurn?: LastTurn;
  /** Where to attach to the tmux session. */
  attach: { socket: string; session: string };
  /** Its token usage today (UTC). */
  usageToday: UsageToday;
  /** Requests and finished jobs it holds. */
  claims: number;
}

export interface ResumeOptions {
  /** The waiting work this orchestrator handles. */
  pending: Pick<PendingWork, 'requests' | 'jobs'>;
  services: Services;
  /** The current time. */
  now: number;
  /** Why it (re)started, e.g. "the daemon started", "failover to node x". */
  reason: string;
  /** The node it runs on. */
  nodeId: string;
  /** The provider resumes the previous conversation on this node. */
  continued: boolean;
}
