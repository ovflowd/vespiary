import type { z } from 'zod';

import type { TargetDeps } from '#git/review-target.mjs';

import type {
  channelAction,
  checksAction,
  proposalDecision,
} from './decision-input.mjs';

export type DecisionInput = z.output<typeof proposalDecision>;
export type DecisionOption = DecisionInput['options'][number];
export type ChannelAction = z.output<typeof channelAction>;
export type ChecksAction = z.output<typeof checksAction>;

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
    commitOnly?: boolean;
    branchWarning?: { version: number; branches: string };
  };
  /** Chosen with a passkey, by a Vespiary that asks for one. */
  confirmed?: boolean;
};

export interface DecisionOrigin {
  by: string;
  principal?: string;
  key?: string;
  detected?: boolean;
  withdrawn?: string;
  landing?: DecisionDetail['landing'];
  /** Vespiary worded this proposal itself. */
  proposal?: boolean;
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
   * The session's passkey confirmation still counts. Only the REST guard
   * can attest to it, as with `passkeyConfirmed`.
   */
  freshPasskey?: boolean;
  /** The request's reference was repeated with the answer. */
  named?: boolean;
  /**
   * Only the merge queue can attest that the decider may approve this
   * landing, which matters when they asked for it themselves.
   */
  landingChecked?: boolean;
  /** Whether the decider had a part in the work they land. */
  ownLanding?: boolean;
  /** Who answers: a person, or the token that does. */
  principal?: string;
  /** The person behind it, and the token they answer through. */
  personId?: string;
  tokenId?: string;
  /** The switches of that token that counted on what it called. */
  lent?: string[];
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
