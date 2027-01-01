import type { FailureKind } from '../models.d.ts';

/** One answer a job waits for before it may run. */
export interface JobWait {
  kind: string;
  id: string;
  ref?: string;
  state?: string;
  since: number;
}

export interface LeaseRequest {
  nodeId: string;
  capacity?: number | null;
  /**
   * The node is at its job limit: it takes nothing but a merge queue
   * candidate that only it may sign.
   */
  signedOnly?: boolean;
  cpu?: import('zod').output<
    typeof import('#config/sections/capacity.mjs').cpuOfferSchema
  >;
  memory?: import('zod').output<
    typeof import('#config/sections/capacity.mjs').memoryOfferSchema
  >;
  memoryBlocked?: (estimate: number) => void;
  cpuBlocked?: () => void;
  /** GPU jobs at once; unset means no limit. */
  gpuCapacity?: number | null;
  labels?: string[];
  projects?: string[];
  /** Ids of projects whose clone the node found damaged: it takes none. */
  heldProjects?: string[];
  signedOut?: string[];
  /** A satellite's account targets, kept to explain the jobs it refuses. */
  pendingTerms?: string[];
  satelliteReady?: (
    provider: string,
    pinned: string | null,
    accountFailover?: boolean
  ) => boolean;
  unavailable?: Record<string, string>;
  /**
   * Most jobs of a provider the node runs at once, such as one per GPU for a
   * local model; a provider at its limit is skipped, not the whole node.
   */
  providerLimits?: Record<string, number>;
  /** Repeating a request whose response was lost returns the job it leased. */
  requestId?: string;
  /**
   * Set for a satellite, which holds no secrets: jobs of file projects, whose
   * snapshots need the remote's credentials, stay for nodes with the store.
   */
  noFileProjects?: boolean;
  /**
   * Set for a node without an agent user, which cannot run Git hooks: writing
   * jobs of projects that have them stay for a node that can.
   */
  noGitHooks?: boolean;
  /**
   * Set for a satellite that would commit `{agent}` as it is: writing jobs of
   * projects with that trailer stay for a node that fills it in.
   */
  noAgentTrailer?: boolean;
}

export interface JobFailure {
  /** What ended the job, if it was not its own work. */
  kind?: FailureKind;
  /** The satellite wrapper whose final usage may still be in flight. */
  attempt?: string;
  memory?: JobResult['memory'];
  baseMoved?: boolean;
  modelRejected?: boolean;
  error: string;
  checkRuns?: import('#executor/check-report.mjs').CheckRun[];
  gateFailureSummary?: string;
  retryable?: boolean;
  exitCode?: number | null;
  /** The ACP adapter's version, and why the CLI ran instead of it. */
  acp?: { version?: string; fallback?: string };
  /**
   * Its account hit a usage limit: requeued from `availableAt` without using
   * up an attempt.
   */
  usageLimited?: { availableAt: number };
}

export interface JobResult {
  /** The satellite wrapper whose final usage may still be in flight. */
  attempt?: string;
  memory?: import('zod').output<
    typeof import('#config/sections/capacity.mjs').memoryOutcomeSchema
  >;
  exitCode?: number | null;
  resultSummary?: string | null;
  /** The job's result.md. */
  resultText?: string | null;
  metadata?: Record<string, unknown>;
}

export type FailureOutcome = 'requeued' | 'parked' | 'failed';
