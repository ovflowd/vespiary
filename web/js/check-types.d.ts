/** What is known about a check or a test. */
export type CheckLabel = 'flaky' | 'slow' | 'breaks';

/** One run of a check on a branch of the project. */
export interface ShownRun {
  at: number;
  branch: string;
  result: 'passed' | 'failed' | 'flaky' | 'unclear';
  durationMs: number | null;
  /** Missing once the job was deleted. */
  jobId: string | null;
  /** The run on GitHub. */
  url: string | null;
  /** Whether only a satellite saw the result. */
  satellite: boolean;
}

/** Work that a check failed before it landed. */
export interface StoppedChange {
  jobId: string;
  title: string;
  at: number;
}

/** A test that failed, passed on retry or was slow. */
export interface ShownTest {
  id: string;
  name: string;
  folder: string;
  labels: CheckLabel[];
  failed: number;
  flaky: number;
  longestMs: number | null;
  /** When it last passed and failed on one commit. Only people are told. */
  flakedAt?: number;
  /** Only the runner printed its name, and its time as exactly as it does. */
  seen?: boolean;
  /** What Vespiary does about it: a job repairs it, it watches the runs after a
   * repair, or two repairs did not help. Only people are told. */
  repair?:
    | { state: 'running'; jobId: string }
    | { state: 'watching'; at: number }
    | { state: 'person' };
}

/** What is known about a check, beside a failure of it. */
export interface KnownCheck {
  id: string;
  name: string;
  labels: CheckLabel[];
  /** Commits on which it passed and failed. */
  flaky: number;
  usualMs: number | null;
  tests: ShownTest[];
}

/** A check that failed in a job, with the tests its report names. The list is
 * empty if some of them are not known. */
export interface JobFailure {
  jobId: string;
  check: string;
  tests: string[] | null;
}

/** What explains the failed checks of some jobs. */
export interface KnownFailures {
  /** Only those with a label or a labelled test. */
  checks: KnownCheck[];
  failures: JobFailure[];
}

/** How one check of a project does. */
export interface CheckOverview extends KnownCheck {
  kind: 'local' | 'github';
  /** Missing while there are too few results. */
  share: { passed: number; of: number } | null;
  failed: number;
  /** Commits with a run that ended without a result. */
  unclear: number;
  /** Branches whose newest commits, many in a row, ended without a result. The
   * branch is missing if the check has only one. */
  silent: { branch: string | null; commits: number }[];
  /** All changes it stopped, of which `changes` has the newest. */
  stopped: number;
  runs: ShownRun[];
  changes: StoppedChange[];
}

/** What the queue can leave out for one candidate. */
export interface CheckPlanShown {
  candidate: string;
  left: {
    name: string;
    how: 'skip' | 'only' | 'later';
    /** The reviewer's number, missing where only the project's setting says so. */
    sure: number | null;
    text: string;
    files?: string[];
    /** Changes this check failed before they landed. */
    stopped: number;
    /** On how many of the commits that left it out, and that have a result,
     * it held. Missing in a plan of an older release. */
    proof?: { held: number; tried: number };
  }[];
  kept: { name: string; why: string }[];
  of: number;
  wrong?: string[];
  /** Whether the check jobs left something out. */
  followed?: boolean;
  /** The queue stopped following plans after two wrong choices. */
  off?: boolean;
}

/** When a check of the merge queue runs, as the project's settings say it. */
export type CheckRunsWhen = 'always' | 'when-it-matters' | 'after-landing';

/** What a project checks and can leave out. */
export interface CheckChoices {
  /** `everything` if no check is ever left out. */
  mode: 'everything' | 'needed';
  /** Whether somebody stored a list of steps for this project. */
  chosen: boolean;
  unreadable: boolean;
  /** Whether the project uses the merge queue, which does the leaving out. */
  queue: boolean;
  /** Whether a reviewer is asked which checks a change does without. */
  reviewer: boolean;
  /** The queue stopped following plans after two wrong choices. */
  stopped: boolean;
  /** Earlier changes with checks left out and a result. */
  record: { held: number; tried: number };
  steps: {
    id: string;
    name: string;
    command: string;
    run: CheckRunsWhen;
    /** May be left out also when no person looks. */
    alone: boolean;
    /** Landings that did not run it before they landed. */
    skipped: number;
    /** Times it failed although it was left out. */
    wrong: number;
  }[];
  /** Questions that a person has not answered: `held` changes would have left
   * the check out, and it passed in all of them. */
  suggested?: { id: string; name: string; minutes: number; held: number }[];
  /** The newest failures of left-out checks. */
  wrongs?: {
    check: string;
    /** When it landed, or else was planned. */
    at: number;
    /** The work, missing once it was deleted. */
    entry?: string;
    commit: string;
    /** The commit it failed on after landing. */
    red?: string;
    /** False if it was caught before the change landed. */
    landed: boolean;
    repair?: 'running' | 'landed' | 'person';
  }[];
}
