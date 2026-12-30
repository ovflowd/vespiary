import type { Settings as Config } from '#config/types.d.ts';
import type { GitOptions } from '#executor/types.d.ts';
import type { Project, Services } from '#services/types.d.ts';

import type { dependencies } from './plan.mjs';

export type Branch = {
  name: string;
  protected: boolean;
  commit: { sha: string };
};
type Policy = Config['gitPolicy'];
export type Job = Awaited<
  ReturnType<Services['jobs']['branchHistory']>
>['jobs'][number];
export type Snapshot = Awaited<ReturnType<typeof dependencies>>;
export type Settings = {
  project: Project;
  policy: Policy;
  rules: string[];
  pulls: Set<string>;
  workBases: Services['jobs']['workBases'];
  now: number;
  skip: string | null;
};
export type Remote = { options: GitOptions; url: string };
/** A branch nothing else needs, and the branch its work is for */
export type Finished = { branch: Branch; job: Job; target: string };
/** Why the target has the work, and when it got there if the queue landed it */
export type Proof = { reason: string; at?: number };
/** By branch */
export type Sightings = Record<
  string,
  { sha: string; target: string; at: number }
>;
