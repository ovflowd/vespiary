import type { Logger } from 'pino';

import type { Services } from '#services/types.d.ts';

import type { HostDeps } from '../types.d.ts';

export type Context = {
  services: Services;
  host: HostDeps;
  log?: Pick<Logger, 'warn'>;
};
export type State =
  | 'queued'
  | 'running'
  | 'passing'
  | 'failing'
  | 'cancelled'
  | 'unknown'
  | 'none';
export interface Failure {
  id: number;
  name: string;
  steps: { name: string; start: number | null; end: number | null }[];
}
export interface Run {
  id: number;
  kind: 'workflow' | 'check';
  name: string;
  url: string;
  start: number | null;
  end: number | null;
  state: State;
  failures: Failure[];
  /** It ended without a verdict, so it proves nothing. */
  skipped?: boolean;
  /** Names the workflow, which the name of a run does not. */
  workflowId?: number;
}
/** Parts of a result GitHub did not give. */
export interface Gap {
  text: string;
  /** Nothing to retry until somebody grants access. */
  denied: boolean;
}
export interface Result {
  sha: string;
  state: State;
  runs: Run[];
  url?: string;
  failures: string[];
  gap?: Gap;
}
export interface Snapshot {
  source?: string;
  config?: string;
  branch?: string;
  problem?: string;
  current?: Result;
  observedAt?: number;
  last?: { sha: string; state: State; at?: number };
  retries?: number;
  history?: (Run & { sha: string })[];
  red?: {
    sha: string;
    since: string;
    at: number;
    url?: string;
    detail: string;
  };
  green?: string;
  started?: number;
  polls?: number;
}
export interface Watch {
  project: string;
  target: string;
  revision: string;
  due: number;
  snapshot: Snapshot;
}
/** Why a step is red, as far as GitHub itself says it. */
export type Cause = 'billing' | 'runner' | 'unknown';
/** A finished run of a watched branch. */
export interface StepRun {
  id: number;
  attempt: number;
  sha: string;
  /** What tells workflows apart: `run-name` can give their runs any name. */
  workflowId: number;
  file: string;
  url: string;
  failing: boolean;
  /** What started it. */
  event: string;
  /** When. A rerun does not change it. */
  created: number | null;
}
/** One red step: a job, or a whole run without a failed job when it is empty. */
export interface StepFailure {
  branch: string;
  workflowId: number;
  /** Its name when the record opened, for people only. */
  workflow: string;
  job: string;
  sha: string;
  url: string;
  runId: number;
  attempt: number;
  /** The Actions job, which is also its check run. */
  jobId: number | null;
  cause: Cause;
}
/** Open until the same step ran and passed. */
export interface StepRecord extends StepFailure {
  id: string;
  /** Records with the same value are one message. */
  notice: string;
  openedAt: number;
  /** A person chose "Leave it", so it stays quiet until it passes. */
  left: boolean;
  /** Vespiary looks into it, so nobody has to do anything. */
  working?: boolean;
  /** What a person reads in place of GitHub's cause. */
  reason?: string;
}
/** How one job of a finished run went, for the history of checks. */
export interface RunResult {
  run: string;
  sha: string;
  /** The watched branch it ran on. */
  branch: string;
  event: string;
  at: number;
  step: import('#services/check-results.mjs').StepResult;
}
/** One finished job of a run. */
export interface StepJob {
  id: number;
  name: string;
  failing: boolean;
  ran: boolean;
  /** What it says about its step, if it ran at all. */
  result?: 'passed' | 'failed' | 'unclear';
  start: number | null;
  end: number | null;
}
/** What the records of red steps are made from. */
export interface StepHost {
  finished(branch: string, workflows: string[]): Promise<StepRun[]>;
  jobs(run: StepRun): Promise<StepJob[]>;
  at(sha: string): Promise<{ runs: StepRun[]; running: boolean }>;
  workflow(run: StepRun): Promise<string>;
  cause(failure: { id: number; ran: boolean }): Promise<Cause>;
  contains(branch: string, sha: string): Promise<boolean>;
}
export interface CiHost {
  client: Awaited<ReturnType<typeof import('./client.mjs').connect>>;
  /** The newest hundred runs of a branch. */
  recent(
    branch: string,
    workflows: string[]
  ): Promise<import('./github.mjs').HostRun[]>;
  head(branch: string | null): Promise<{ branch: string; sha: string }>;
  result(sha: string, workflows: string[]): Promise<Result>;
  history(
    branch: string,
    workflows: string[]
  ): Promise<(Run & { sha: string })[]>;
  failures(run: number): Promise<Failure[]>;
  log(failure: Failure): Promise<string>;
  diff(from: string, to: string): Promise<string>;
}
