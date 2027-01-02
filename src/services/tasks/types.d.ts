import type { TaskIssueLink } from '../issues/task-links.mjs';
import type { ServiceDeps, Services } from '../types.d.ts';

export type TaskStage = 'open' | 'done' | 'dropped';

/**
 * How far a task is. Its jobs say it. It is saved on the task, which lists read,
 * and a single task works it out anew.
 */
export type TaskProgress =
  | 'todo'
  | 'queued'
  | 'running'
  | 'review'
  | 'landing'
  | 'needs-you'
  | 'done'
  | 'left-out';

export interface TaskIssue {
  url: string;
  key: string;
  path: string;
}

/** A task somebody wrote down. */
export interface PlannedTask {
  id: string;
  projectId: string;
  title: string;
  body: string;
  stage: TaskStage;
  /** Who does it, in which case Vespiary never starts it. */
  personId: string | null;
  issue: TaskIssue | null;
  /** The job its last Start queued. */
  jobId: string | null;
  /** Added from an issue, whose title is the Git host's words. */
  fromIssue: boolean;
  /** The goal it is a part of. */
  goalId: string | null;
  /** The tasks that have to be done before Vespiary starts it. */
  needs: string[];
  createdBy: string;
  /** `vespiary` once its work landed, else who marked it. */
  doneBy: string | null;
  createdAt: number;
  updatedAt: number;
  revision: number;
}

/** A task with how far it is, and why it waits. */
export interface TaskView extends PlannedTask {
  issueLink: TaskIssueLink | null;
  state: TaskProgress;
  reason: string | null;
  /** The job the state comes from. */
  workId: string | null;
  /** Whether Start would queue a job now, as far as the task goes. */
  startable: boolean;
  /** Whether it is the first or last open task of its project. */
  first: boolean;
  last: boolean;
}

/** A job of a task that stands for itself. */
export interface TaskJob {
  id: string;
  title: string;
  state: string;
  /** Somebody added it, so it can be taken out again. */
  linked: boolean;
}

export interface TaskDetail extends TaskView {
  /** The newest ones; `jobCount` has them all. */
  jobs: TaskJob[];
  jobCount: number;
}

/** The columns of the board, and what the list can be narrowed to. */
export type TaskColumn = 'todo' | 'active' | 'needs-you';
export type TaskShown = TaskColumn | 'open' | 'done' | 'left-out';
export type TaskSort = 'order' | 'updated' | 'title';

export interface TaskPage {
  /** Those of a board come without their `body`. */
  tasks: (Omit<TaskView, 'body'> & { body?: string })[];
  total: number;
  offset: number;
  /** The open tasks under the filters. */
  open: number;
  done: number;
  leftOut: number;
  /** How many tasks each column of the board has, when it was asked for. */
  columns?: Record<TaskColumn, number>;
}

export interface TaskQuery {
  scope: readonly string[] | null;
  project?: string;
  /** A goal, or `none` for the tasks of no goal. */
  goal?: string;
  q?: string;
  state?: TaskShown;
  sort?: TaskSort;
  view?: 'board';
  offset?: number;
  limit?: number;
}

export type BoardMembership = 'matching' | 'added';
export type BoardLayout = 'board' | 'table';

export interface BoardColumn {
  id: string;
  name: string;
  /** The states it holds, none of them for one that work moves nothing into. */
  states: Exclude<TaskProgress, 'todo'>[];
}

export interface Board {
  id: string;
  name: string;
  /** `person:<id>`, or `cli` for the command on the server. */
  ownerId: string;
  shared: boolean;
  membership: BoardMembership;
  /** Null for every project, which only a private board may say. */
  projects: string[] | null;
  /** `person` is `me`, `nobody` or a person's id. */
  filter: { person?: string; q?: string; goal?: string };
  columns: BoardColumn[];
  layout: BoardLayout;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/** Who reads a board. */
export interface BoardViewer {
  by: string;
  personId: string | null;
  /** The projects they may read, or null for all. */
  scope: string[] | null;
  /** An orchestrator, which may search no words. */
  blind?: boolean;
}

export interface BoardQuery {
  view?: 'board';
  column?: string;
  project?: string;
  q?: string;
  sort?: TaskSort;
  offset?: number;
  limit?: number;
}

export type BoardTask = TaskView & { columnId: string };

export interface BoardTaskPage {
  columns: (BoardColumn & { total: number })[];
  /** Those of the board view come without their `body`. */
  tasks: (Omit<BoardTask, 'body'> & { body?: string })[];
  total: number;
  offset: number;
  /** The open tasks of the board that no column takes. */
  unplaced: number;
}

/** Who writes a task. */
export interface TaskWriter {
  /** `person:<id>`, or `cli` for the command on the server. */
  by: string;
  personId: string | null;
  /** Whether they may steer work in the task's project. */
  steer: boolean;
  /** Whether a job they queue may comment on and close its linked issues. */
  delivers?: boolean;
}

/**
 * `draft` until somebody presses Start, then `open` while Vespiary works
 * through it, `paused` while it starts nothing, and `done`.
 */
export type GoalStage = 'draft' | 'open' | 'paused' | 'done';

/** Tasks that belong together, worked through in order once started. */
export interface TaskGoal {
  id: string;
  projectId: string;
  title: string;
  body: string;
  stage: GoalStage;
  /** Why it is paused, or why nothing of it starts now. */
  reason: string | null;
  /** When it was started or resumed last. */
  startedAt: number | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  revision: number;
}

/** A goal with how its tasks are. `total` leaves out those left out. */
export interface GoalView extends TaskGoal {
  total: number;
  done: number;
  running: number;
  needsYou: number;
  leftOut: number;
}

export type GoalTask = TaskView & {
  /** Why Vespiary does not start it yet, when a reason is not its state's. */
  waits: string | null;
};

export interface GoalDetail extends GoalView {
  /** In their order. */
  tasks: GoalTask[];
  /** Tasks they wait for that have left the goal. */
  elsewhere: Pick<PlannedTask, 'id' | 'title' | 'stage'>[];
}

export interface GoalPage {
  goals: GoalView[];
  total: number;
  offset: number;
  /** How many goals are done. */
  finished: number;
  /** The open tasks needing attention across the goals matching the query. */
  needsYou: number;
  /** The tasks of any goal, which the list of the others leaves out. */
  grouped: { open: number; done: number; leftOut: number };
}

export interface GoalQuery {
  scope: readonly string[] | null;
  project?: string;
  state?: 'open' | 'done';
  offset?: number;
  limit?: number;
}

/** What the Start of a goal shows, and vouches for. */
export type GoalStartPreview = {
  /** Stands for all that is shown: Start is refused once any of it changed. */
  plan: string;
  /** Why it cannot be started as it is. */
  refusal: string | null;
  title: string;
  body: string;
  tasks: {
    id: string;
    title: string;
    body: string;
    issueLink: TaskIssueLink | null;
    /** The issue linked to it. */
    issue: { key: string; url: string } | null;
    /** The titles of the tasks it waits for. */
    after: string[];
    /** Why Vespiary will not start this one. */
    note: string | null;
  }[];
};

/** What Start shows. Characters nobody would see are written out. */
export type TaskStartPreview = {
  issueLink?: TaskIssueLink;
  revision: number;
  startable: boolean;
  title: string;
  body: string;
  /** The issue linked to a task somebody wrote. */
  linked: { key: string; url: string } | null;
  /** The issue a task was added from. */
  issue: { key: string; url: string } | null;
  /**
   * That issue's words as a job would get them, or null when unreadable, and
   * whether somebody who is not on Vespiary may have written them.
   */
  written: { title: string; body: string; outside: boolean } | null;
};

export type TaskDeps = ServiceDeps &
  Pick<Services, 'projects' | 'settings' | 'issues' | 'people' | 'queue'>;
