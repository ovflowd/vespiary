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
export interface CiHost {
  head(branch: string | null): Promise<{ branch: string; sha: string }>;
  result(sha: string, workflows: string[]): Promise<Result>;
  history(
    branch: string,
    workflows: string[]
  ): Promise<(Run & { sha: string })[]>;
  log(failure: Failure): Promise<string>;
  diff(from: string, to: string): Promise<string>;
}
