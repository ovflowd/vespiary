import type { z } from 'zod';

import type { TargetDeps } from '#git/review-target.mjs';

import type { decisionInput } from './decision-input.mjs';

export type DecisionInput = z.output<typeof decisionInput>;
export type DecisionOption = DecisionInput['options'][number];
/** The page of a Git host with everything a landing adds, as the queue built it. */
export interface LandingChange {
  /** What people call the host, e.g. `GitHub` or `git.example.com`. */
  host: string;
  url: string;
}

export type DecisionDetail = Pick<
  DecisionInput,
  'context' | 'options' | 'recommendation' | 'default' | 'work_ref'
> & {
  detected?: boolean;
  withdrawn?: string;
  choice?: string;
  note?: string;
  /**
   * Set by the merge queue only. `change` is null when no host shows it,
   * `commits` are the two that it compares, and `quoted` says whether the
   * orchestrator worded the decision.
   */
  landing?: {
    key: string;
    base: string;
    change?: LandingChange | null;
    commits?: { base?: string; head?: string };
    quoted?: boolean;
    branchWarning?: { version: number; branches: string };
  };
};

export interface DecisionOrigin {
  by: string;
  principal?: string;
  key?: string;
  detected?: boolean;
  withdrawn?: string;
  landing?: DecisionDetail['landing'];
}

import type {
  BoundOperations,
  PersonPermissions,
  ProjectsService,
  ServiceDeps,
  Services,
  SettingsService,
} from './types.d.ts';

export interface ApprovalDecision {
  reviewChoice?: 'land' | 'another' | 'three' | 'sweep';
  option?: string;
  note?: string;
  /** Only the REST guard can attest to an interactive confirmation. */
  passkeyConfirmed?: boolean;
  /**
   * Only the merge queue can attest that the decider lands their own work
   * because nobody else can approve it.
   */
  onlyApprover?: boolean;
  principal?: string;
  approve: boolean;
  by: string;
  via: string;
  roles: string[];
  /** The decider's own permissions, when they have any. */
  permissions?: PersonPermissions | null;
}

export interface ApprovalsDeps
  extends ServiceDeps, Pick<Services, 'kv'>, TargetDeps {
  removeEntry: (approval: import('./types.d.ts').Approval) => Promise<void>;
  verifyTerms: (id: string, person: string, since: number) => Promise<boolean>;
  queue: BoundOperations<{
    cancel: typeof import('./queue/control.mjs').cancel;
    resume: typeof import('./queue/control.mjs').resume;
    setModel: typeof import('./queue/model.mjs').setModel;
  }>;
  settings: SettingsService;
  projects: ProjectsService;
  pollMs: number;
}
