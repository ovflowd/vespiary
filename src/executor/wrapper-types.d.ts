import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { FileHandle } from 'node:fs/promises';

import type { z } from 'zod';

import type { Settings } from '#config/types.d.ts';
import type { KeyMask } from '#core/key-mask.mjs';
import type { MaskedLog } from '#core/masked-log.mjs';
import type { Paths } from '#core/types.d.ts';
import type {
  ObservedWindow,
  ProviderAdapter,
  ProviderEvent,
  UsageEntry,
} from '#providers/types.d.ts';

import type {
  agentReplySchema,
  agentRequestSchema,
  launchSpecSchema,
} from './schemas.mjs';

export interface PidInfo {
  /** The wrapper (its process group holds nothing else). */
  pid: number;
  startTime: number | null;
  attempt?: string;
  /** The leader supervising the agent’s process group. */
  agentPid?: number | null;
  agentStartTime?: number | null;
}

export type StatusReason =
  | 'exit'
  | 'timeout'
  | 'cancelled'
  | 'provider-config'
  | 'spawn-error'
  | 'setup-error';

export type GateUsage = UsageEntry & {
  fix?: z.output<typeof import('#services/fix-usage.mjs').fixUsage>;
};
export interface JobStatus {
  /** Model the agent's usage names, before the selected one fills in. */
  reportedModel?: string | null;
  /** Every model in the usage, if the agent named all of them. */
  reportedModels?: string[];
  gatePassed?: boolean;
  rechecked?: boolean;
  gateFailureSummary?: string;
  checkRuns?: import('./check-report.mjs').CheckRun[];
  /** Checks that the gate left out on the author's word. */
  checksLeftOut?: string[];
  mergeReport?: string[];
  /** Why a check could not run, or an empty text, in the same order. */
  checkProblems?: string[];
  resourceError?: string;
  memoryPeak?: number;
  /** The launch this status belongs to. */
  attempt?: string;
  exitCode: number | null;
  signal: string | null;
  reason: StatusReason;
  error: string | null;
  /** The agent reported a failed run (even with exit code 0). */
  isError: boolean;
  sessionId: string | null;
  resultText: string;
  usage: GateUsage[];
  /** The account's usage windows the run reported, if any. */
  windows?: ObservedWindow[];
  /** Why the ACP bridge ran the CLI instead of its adapter. */
  adapterFallback?: string;
  startedAt: number;
  finishedAt: number;
}

export type LaunchSpec = z.output<typeof launchSpecSchema>;

export interface ChildExit {
  configurationError?: string | null;
  code: number | null;
  signal: string | null;
  errorCode?: string;
  spawnError: string | null;
}

export interface ProcStat {
  pid: number;
  /** R, S, D, Z, ... */
  state: string;
  ppid: number;
  pgrp: number;
  /** Clock ticks. */
  utime: number;
  /** Clock ticks. */
  stime: number;
  /** Clock ticks of the children it waited for, and of theirs. */
  waitedTime?: number;
  /** Clock ticks after boot (stable identity of a pid). */
  startTime: number;
  threads?: number;
  rssPages: number;
}

export type JobLimits = Settings['executor']['limits'] & {
  cpuAffinity?: string;
};

export interface LaunchRequest {
  slice?: string;
  memoryHigh?: number;
  attempt?: string;
  properties?: string[];
  limits?: JobLimits;
  jobId: string;
  /** The wrapper command line (`node …/vespiary.mjs exec-wrapper --job <id>`). */
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  /** The wrapper's own stdout/stderr (detached launcher). */
  logFile: string;
  launcher: 'systemd' | 'detached';
}

export interface LaunchResult {
  launcher: 'systemd' | 'detached';
  pid: number | null;
  unit: string | null;
}

export type AgentRequest = z.input<typeof agentRequestSchema>;
export type AgentReply = z.output<typeof agentReplySchema>;
/** What a launcher's unit leaves its user, for `vespiary doctor`. */
export type LauncherIdentity = NonNullable<AgentReply['identity']>;
/** How bubblewrap ran for the sandbox probe (`vespiary doctor`). */
export type SandboxProbe = NonNullable<AgentReply['sandbox']>;
/** How a GPU container ran for the GPU probe (`vespiary doctor`). */
export type GpuProbe = NonNullable<AgentReply['gpu']>;
export type GpuVendor = 'nvidia' | 'amd';
/** The GPU a job gets, and the `docker run` flags that hand it over. */
export interface GpuGrant {
  vendor: GpuVendor;
  dockerArgs: string[];
}

/** Text an agent's output stream carried so far. */
export interface CollectedText {
  sessionId: string | null;
  /** The text of the result event, which wins over the streamed text. */
  resultText: string | null;
  /** Text since the last tool call. */
  streamText: string;
  /** The last text event alone. */
  lastText: string;
  /** From the agent or the wrapper, so it does not mean that the run failed. */
  lastError: string | null;
  /** The agent's last word on the run was an error event. */
  errored: boolean;
  /** A result event reported a failed run. */
  isError: boolean;
}

/** What an agent's output held once it exited. */
export interface CollectedOutput {
  sessionId: string | null;
  finalText: string;
  /** The agent's last message, for an agent that reports each as one event. */
  lastText: string;
  lastError: string | null;
  isError: boolean;
  usage: UsageEntry[];
  /** The usage is the whole session's, from the CLI's own log. */
  sessionTotal?: boolean;
  windows: ObservedWindow[];
  /** Why the ACP bridge ran the CLI instead of its adapter. */
  adapterFallback?: string;
}

export interface OutputCollector {
  /** Takes the next chunk of stdout and handles every line it completes. */
  push(chunk: Buffer, log?: MaskedLog): void;
  /** Handles a last line the agent did not end with a newline. */
  flush(log?: MaskedLog): void;
  /** Notes an error the wrapper ran into, unless the agent reported one. */
  noteError(message: string): void;
  resetTurn(separate?: boolean): void;
  setReport(text: string): void;
  result(): CollectedOutput;
}

/** Runs the exec wrapper's children and stops them on a cancel or timeout. */
export interface Supervisor extends Disposable {
  /** Why the children stopped: `exit` while nobody stopped them. */
  readonly reason: 'exit' | 'timeout' | 'cancelled';
  /** The reason, once a signal already on its way was heard. */
  settled(): Promise<'exit' | 'timeout' | 'cancelled'>;
  stop(why: 'timeout' | 'cancelled'): void;
  kill(): void;
  run(
    command: string,
    args: string[],
    spawnOptions: SpawnOptions & { privateFiles?: boolean },
    onStart?: (child: ChildProcess) => void
  ): Promise<ChildExit>;
}

/** The job files `Paths.job()` names. */
export type JobFiles = ReturnType<Paths['job']>;

/** One exec wrapper run, from the launch the daemon wrote. */
export interface WrapperRun {
  fixEnv?: Record<string, string>;
  fixUsage?: GateUsage[];
  liveFix?: () => GateUsage[];
  beforeFallback?: UsageEntry[];
  fallbackMs?: number;
  /** What reading along with the checks took so far. */
  seenMs?: number;
  checkRuns?: import('./check-report.mjs').CheckRun[];
  /** Names of the checks that the last round of the gate left out. */
  leftOut?: string[];
  mergeReport?: string[];
  checkProblems?: string[];
  checkDirs?: Record<string, string>;
  /** How long the job waited for check slots so far. */
  checkWaitedMs?: number;
  spec: LaunchSpec;
  files: JobFiles;
  /** What the wrapper's files get: group-readable when it runs as the agent user. */
  mode: number;
  env: Record<string, string>;
  /** Hides the job's keys in what it prints. */
  mask: KeyMask;
  pidInfo: PidInfo;
  parseOutputLine: (line: string) => ProviderEvent | null;
  /** The provider, when the launch names a known one. */
  adapter: ProviderAdapter | null;
  /** Folders whose sockets lead out of a review's sandbox. */
  hidden?: string[];
}

/** The agent's streams, and the collector its stdout goes to. */
export interface AgentIo {
  stdin: FileHandle | null;
  stderr: FileHandle;
  output: MaskedLog;
  /** Closes what a run of the agent leaves open, once the job's last one ended. */
  leftovers: AsyncDisposableStack;
  collector: OutputCollector;
}

/** How the exec wrapper's children ended. */
export interface ChildrenEnd {
  exit: ChildExit;
  setupError: string | null;
  gateFailureSummary?: string;
  reason: Supervisor['reason'];
}
