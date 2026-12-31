import type { FinalizeResult } from '#executor/types.d.ts';
import type { Job, JobFailure } from '#services/types.d.ts';

export interface QueueJobLinks {
  parentId?: string;
  depends?: string[];
}

export interface QueueEvidence {
  mergeBranch?: string;
  [key: string]: unknown;
}

type LeasedJob = Job & { leaseToken: string };
type MaybeEnd = JobFailure | undefined;

export interface QueueHooks {
  /** Who queues submitted work. */
  queuedBy?: string;
  /** Submitted work is queued as Start of a task from an issue does. */
  issueTask?: boolean;
  /** Recheck leadership before the next operation. */
  authorize?: () => Promise<void>;
  /** Host checks pass unless a scenario supplies an answer. */
  required?: (sha: string, named?: boolean | 'configured') => Promise<boolean>;
  /** Run daemon Git in its sandbox and fixture Git outside it. */
  sandboxed?: boolean;
  /** Build a candidate outside the fixture checkout. */
  build?: (
    job: LeasedJob,
    signing?: string[][]
  ) => Promise<{ result: FinalizeResult; from: string }>;
  /** An absent result simulates a worker crash. */
  checkRuns?: object[];
  check: (ref: string, job: Job) => Promise<string | string[] | undefined>;
  crash?: string;
  /** Fail before the worker starts. */
  end?: (job: Job) => MaybeEnd | Promise<MaybeEnd>;
  /** Workers take turns leasing jobs. */
  nodes?: string[];
  /** Those of them that are satellites, where Vespiary writes no commits. */
  satellites?: string[];
  /** Labels that a node offers when it leases. */
  labels?: Record<string, string[]>;
  repair?: (job: Job) => Promise<void>;
  signing?: string[][] | ((job: LeasedJob) => string[][] | undefined);
  problem?: string;
  publish?: (job: Job) => string | undefined;
  /** Collects the branches of submitted work, to be pushed all at once. */
  unpushed?: string[];
  verdict: (job: Job) => Promise<string | undefined>;
}

export type Step = { sha: string; by: 'target' | 'work' | 'landing' };

export type Review = { fork: string; head: string; base: string };

export type Profile = {
  files: number;
  lines: number;
  work: number;
  target: number;
  merges: number;
  revert: number;
  part: number;
  tricks: number;
  hot: number;
  partial: number;
  crossed?: number;
};

export type Outcome = {
  outcome: 'landed' | 'conflict' | 'asked' | 'unchanged';
  reason?: string;
  result?: string;
  repaired?: boolean;
  hunks?: string;
};

export type Share = { net: number; lost: number; gained: number };
