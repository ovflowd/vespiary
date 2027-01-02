import type { z } from 'zod';

import type { ReplayReport, Hunk } from '#executor/conflict-hunks.mjs';
import type { Range } from '#executor/shared-version.mjs';
import type { Choice } from '#services/check-plan.mjs';
import type { SettingsService, KvService, Job } from '#services/types.d.ts';
import type { ModuleContext } from '#src/types.d.ts';

import type { Batch } from './batch.mjs';
import type { Coverage } from './containment.mjs';
import type { controls } from './control.mjs';
import type { Digest } from './digest.mjs';
import type { Gate } from './gate-repair.mjs';
import type { Policy } from './repair-policy.mjs';

export type LaneContext = Pick<ModuleContext, 'services' | 'clock'>;

export type Enrollment = {
  project: string;
  id: string;
  head: string;
  review: string;
  autopilot?: boolean;
};

/** One person's approval of the reviewed change of an entry, given on one tested
 * version of it. Up to 0.1.0 an entry held one, in `approved`, without a time or
 * passkey. */
export type Approval = {
  by: string;
  /** Milliseconds since the Unix epoch. */
  at?: number;
  /** Id of the passkey it was confirmed with. */
  passkey?: string;
  base?: string;
  candidate?: string;
  review?: string;
  head?: string;
  commitOnly?: boolean;
  /** Start of the reviewed range. */
  fork?: string;
  /** Settings of the queue it was given under. */
  terms?: string;
  /** Commit of the target below the candidate. */
  target?: string;
};

export interface StartCheck {
  /** The `reviewedBase` that was compared. */
  from: string;
  /** From it down, the commits whose changes the target lacks. */
  lacking: string[];
}

export type Entry = {
  id: string;
  head: string;
  /** Review timestamp in milliseconds since the Unix epoch. */
  reviewedAt: number;
  review: string;
  priority: number;
  depends: string[];
  state: string;
  base?: string;
  integration?: string;
  baseline?: string[];
  checks?: string[];
  candidate?: string;
  /** Target tip observed when confirming the landing. */
  observedBase?: string;
  branch?: string;
  reason?: string;
  /** Candidate revision that produced the recorded check results. */
  checkedHead?: string;
  /** Target revision used for those checks. */
  checkedBase?: string;
  results?: string[];
  author?: string;
  /** Lease identifier persisted before attempting the push so recovery can verify it. */
  inFlight?: string;
  requester?: string;
  people?: string[];
  approvals?: Approval[];
  /** It waits for a person, so the rest of its branch lands first. */
  aside?: boolean;
  /** When the host was last asked about approved work that stood aside, and how
   * many approvals it had then. */
  asidePoll?: { at: number; given: number };
  /** Enough people approved work that was rebuilt since, so the next pass
   * lands it. Up to then it reads as undecided to an earlier release. */
  ready?: boolean;
  /** Commit of the target that the candidate was built on, below any others. */
  under?: string;
  /** When a person, or with `*` an owner, took back a rejection. */
  lifted?: Record<string, number>;
  /** Set once enough people approved. */
  approved?: string;
  /** Target revision paired with the approved candidate. */
  approvedBase?: string;
  /** Exact candidate covered by the approval. */
  approvedHead?: string;
  actor?: string;
  decisionRef?: string;
  retries?: number;
  fix?: string;
  /** A local check or a required one failed it, so it gets fewer fixes. */
  checkFailed?: boolean;
  /** A required check failed it, so the queue starts a fix only once the cause
   * turned out to be the code. `reason` is that of the failure. */
  ciCause?: {
    since: number;
    reason: string;
    looked?: number;
    /** The job that looks, once there is one. */
    job?: string;
    /** Nothing may be looked for right now. */
    idle?: boolean;
    /** Since when a node of another release holds the search back. */
    blocked?: number;
    /** It could go on again then, so waiting counts from there. */
    held?: number;
    verdict?: 'code' | 'told';
  };
  /** The candidate whose checks the queue ran once more by itself, which it
   * does only once until a person retries. */
  ciRepeated?: string;
  sourceBranch?: string;
  /** Starting revision of the change inspected by review. */
  reviewedBase?: string;
  /** How that start compares with the target the candidate was built on. */
  startCheck?: StartCheck;
  inspected?: string;
  /** Policy version under which retrying this failure would give the same result. */
  settled?: string;
  awaitsNode?: boolean;
  rebases?: number;
  started?: number;
  transportRetries?: number;
  credentials?: number;
  retryAt?: number;
  attempt?: number;
  limit?: number;
  account?: string;
  alerted?: boolean | string;
  cause?: string;
  series?: string;
  supersededBy?: string;
  history?: string[];
  subjects?: Record<string, string>;
  messageRetry?: boolean;
  direct?: boolean;
  stackedOn?: string;
  repair?: Repair;
  accepted?: { policy: string; head: string; fork: string; pairs: Pair[] };
  plain?: string;
  /** Set on work of a fix job that the queue started for a failed entry. */
  mergeFix?: 'independent' | 'unconfirmed';
  /** Work of a CI repair, which nobody asked for. A person approves each. */
  ciRepairWork?: boolean;
  /** Work Vespiary started by itself. A person approves a protected change. */
  selfStarted?: boolean;
  /** Work that repairs flaky or slow tests. A person approves each. */
  testRepair?: boolean;
  /** Names of those tests: data of the project. */
  repairedTests?: string[];
  /** Work for a task added from an issue. It goes by protected paths too. */
  issueTask?: boolean;
  /** The first protected path of that change, empty without one, null if it
   * could not be read. It counts for this head and reviewed base only, and
   * for `candidate` once that was read too. */
  protectedChange?: {
    head: string;
    base?: string;
    candidate?: string;
    path: string | null;
    /** For a repair of tests, the first file that may ask less now. */
    eased?: string;
  };
  /** Failed conflict repair attempts of earlier builds of this entry. */
  repairSpent?: number;
  range?: { bases: string[]; base?: string };
  unverified?: string;
  netRange?: boolean;
  reworked?: boolean;
  deferred?: string;
  repairs?: string[];
  batch?: Batch;
  leader?: string;
  solo?: boolean;
  unproven?: string;
  checksWait?: {
    candidate: string;
    since: number;
    missingAt?: number;
    missingReason?: string;
    polledAt?: number;
    protected?: boolean;
  };
  gate?: Gate;
  comparedAt?: number;
  /** How often Git was stopped while it compared this with one target. */
  stopped?: { tip: string; times: number; at: number };
  /** Git was stopped while it fetched this together with others. */
  unshared?: boolean;
  /** Hashed reviewed paths for scheduling only. */
  pathKeys?: string[];
  /** Hashed strict ancestors of reviewed paths for scheduling only. */
  ancestorKeys?: string[];
  overlap?: Coverage;
  /** Commands of the check jobs in `checks`, unless they are every check. */
  ran?: string[][];
  /** Why only a person may approve on what those jobs found. */
  needsLook?: string;
  /** What the checks of `candidate` can do without. */
  plan?: Choice & {
    candidate: string;
    /** The part of the code that the change is in. */
    folder: string;
    /** What the plan has the queue run, unless it stopped following plans. */
    run?: string[][];
    /** Whether the check jobs left something out or ran another command. */
    followed?: boolean;
    off?: boolean;
    /** Left-out checks that failed. */
    wrong?: string[];
  };
  needsPerson?: boolean;
  failedAt?: number;
  /** Time the entry entered the retired group, in epoch milliseconds. */
  leftAt?: number;
  /** Confirmed landing time in epoch milliseconds, absent on older entries. */
  finishedAt?: number;
};

export type GrantEnd = {
  why:
    | 'settings'
    | 'revoked'
    | 'rejection'
    | 'lost'
    | 'rules'
    | 'unkeyed'
    | 'expired';
  by?: string;
  /** When it ran out. */
  at?: number;
  /** For `settings` until it is stored: when the grant would have run out. */
  until?: number;
  /** For `settings`: the parts it was given under, and those that changed. */
  basis?: Record<string, string>;
  changed?: string[];
};

export type Lane = {
  waitingCheck?: {
    entry: string;
    candidate: string;
    name: string;
    id?: number;
    state: 'queued' | 'running' | 'pending';
    since: number;
    sampled?: number;
    backlog?: number;
  };
  reportedChecks?: string[];
  yieldCheckPoll?: boolean;
  project: string;
  name: string;
  base: string;
  key: string;
  terms: string;
  paused: boolean;
  pauseReason?: string;
  /** The queue paused, as over a red branch, and nobody asked for it. */
  stoppedItself?: boolean;
  automatic?: boolean;
  entries: Entry[];
  grant?: {
    actor: string;
    until: number;
    since: number;
    passkey?: string;
    /** The landing approval rule it was given under (`digestRules`). */
    rules?: string;
    /** A digest of each part of the settings it was given under. */
    basis?: Record<string, string>;
    automatic?: boolean;
    authorityRevision?: number;
    covered?: string[];
    excluded?: string[];
    /** The unticked commits by job, whichever review of them is current. */
    excludedCommits?: string[];
  };
  /** Why the last grant was taken away, until the next one. */
  grantEnded?: GrantEnd;
  /** Commits an owner ever left out of a grant, which the orchestrator does
   * not approve. */
  declined?: string[];
  digest?: Digest;
};

export type Attempt = {
  effective?: string;
  reported?: string;
  /** Every model in the writer's usage. */
  models?: string[];
  target: string;
  id: string;
  status: string;
  duration: number;
  tokens: number;
};

export type Pair = {
  key: string;
  answer: string;
  writer: Pick<Attempt, 'target' | 'effective' | 'reported' | 'models'>;
};

export type Repair = {
  pairs?: Pair[];
  cheap?: 'recall';
  policy: string;
  models: string[];
  stage: string;
  report: ReplayReport;
  /** A satellite ran one of the integrations. The entry keeps only the last. */
  onSatellite?: boolean;
  attempts: Attempt[];
  pending?: Hunk[];
  prefix?: string[];
  active?: string;
  review?: string;
  reviewer?: string;
  first?: Hunk[];
  feedback?: string;
  spent?: number;
  /** Models that failed to review this result. */
  unfit?: string[];
  reviewIdentity?: string;
  reviewModel?: string;
  approved?: string;
  verified?: { head: string; base: string; parent: string; reason: string };
};

export type RepairRequest = {
  ctx: ModuleContext;
  source: Job;
  e: Entry;
  policy: Policy & { bases: string[] };
};

export interface QueuePosition {
  lane: Lane;
  entry: Entry;
}
export interface QueueSettingsContext {
  services: {
    settings: SettingsService;
    kv: Pick<KvService, 'get'> & Partial<Pick<KvService, 'keys'>>;
    jobs?: {
      get: (id: string) => Promise<{ metadata: Record<string, unknown> }>;
    };
  };
}
export interface QueueControl {
  input: z.infer<typeof controls>;
  actor: string;
}

/** One commit of a candidate, byte for byte: its content, the author line and
 * the message. A squash can keep the reviewed author and compose a new
 * message. Older plans with a null author require the project's profile.
 */
export type Expected = {
  tree: string;
  author: string | null;
  message?: string;
};

/** What the queue itself worked out about a candidate before anybody built it.
 * `title` is the approved title of a commit the executor writes itself.
 */
export type Plan = { commits: Expected[]; first: string[]; title?: string };

/**
 * Target, reviewed range and history policy. `replays` with conflict repair
 * on, `unsigned` if nobody needs the plan */
export type Work = Range & {
  method: string;
  replays?: boolean;
  leader?: boolean;
  title?: string;
  subjects?: Record<string, string>;
  unsigned?: boolean;
};

/** A plan and how far the signatures for it got. `below` is the commit that
 * the last signature made: without it no later commit is signed.
 * `train` names the one job the entry waits for.
 */
export type Lending = Plan & {
  entry: string;
  target: string;
  train: string;
  next: number;
  below?: string;
};

/** What the queue keeps of a candidate job that any node may take.
 */
export type Queued = { plan?: Plan; answers?: string[] };

/** Where a candidate that needs the project's signature is built: on any node
 * if this node knows its commits and lends its signer for exactly those, else
 * on this node.
 */
export type Place = { plan?: Plan; nodeAffinity?: string };

/** Whether a queue wants signatures */
export type Signed = { requireSignature: boolean };

/** What the queue knows of a change when it places its candidate: `lead` is
 * the conflict with its target and files, or whatever else Git refused. With
 * `repairs` the queue repairs conflicts itself, and with `generated` a command
 * of the repository writes the files again.
 */
export type Found = {
  lead: string;
  target: string;
  repairs?: boolean;
  generated?: boolean;
};
