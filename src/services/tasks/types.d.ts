import type { ServiceDeps, Services } from '../types.d.ts';

export type TaskStage = 'open' | 'done' | 'dropped';

/** How far a task is, worked out from its jobs when it is read. */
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
  createdBy: string;
  /** `vespiary` once its work landed, else who marked it. */
  doneBy: string | null;
  createdAt: number;
  updatedAt: number;
  revision: number;
}

/** A task with how far it is, and why it waits. */
export interface TaskView extends PlannedTask {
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

export interface TaskPage {
  tasks: TaskView[];
  total: number;
  offset: number;
  /** The open tasks under the filters. */
  open: number;
}

export interface TaskQuery {
  scope: readonly string[] | null;
  project?: string;
  q?: string;
  offset?: number;
  limit?: number;
}

/** Who writes a task. */
export interface TaskWriter {
  /** `person:<id>`, or `cli` for the command on the server. */
  by: string;
  personId: string | null;
  /** Whether they may steer work in the task's project. */
  steer: boolean;
}

export type TaskDeps = ServiceDeps &
  Pick<Services, 'projects' | 'settings' | 'issues' | 'people' | 'queue'>;
