import type { z } from 'zod';

import type { TASK_STATES } from '../constants.mjs';
import type { JobState, Project, ServiceDeps, Services } from '../types.d.ts';
import type { hostKind, issuePatch, itemKind } from './references.mjs';

export type HostKind = z.infer<typeof hostKind>;
export type ItemKind = z.infer<typeof itemKind>;
export type IssuePatch = z.infer<typeof issuePatch>;

export interface IssueRepository {
  projectId: string;
  connectionId: string;
  domain: string;
  path: string;
  webPath?: string;
  endpoint?: string;
  host: HostKind;
}

export interface IssueSummary extends IssueRepository {
  kind: ItemKind;
  key: string;
  url: string;
  title: string;
  state: 'open' | 'closed' | 'merged' | null;
  refreshedAt: number;
  authorized?: boolean;
  /** Found in commit text, not chosen by whoever queued or linked the job. */
  discovered?: boolean;
}

export interface IssueItem extends IssueSummary {
  body: string;
  comments: string[];
  labels: string[];
  assignee: string | null;
  updatedAt: number;
}

export interface JobLinks {
  issues: IssueSummary[];
  board?: string;
  milestone?: string;
}

export interface IssueProvider {
  repo: IssueRepository;
  read(
    kind: ItemKind,
    key: string,
    comments?: boolean
  ): Promise<IssueItem | null>;
  search(query: string, kind?: 'pull' | 'issue'): Promise<IssueItem[]>;
  /**
   * The host's numbers of everyone who wrote or changed the title or the text,
   * or null where the host does not say.
   */
  writers(kind: 'issue' | 'pull', key: string): Promise<string[] | null>;
  /** A page of the repository's open issues, the latest first. */
  listOpen(query: {
    q: string;
    page: number;
  }): Promise<{ issues: IssueItem[]; more: boolean }>;
  hasComment(key: string, body: string): Promise<boolean>;
  comment(key: string, body: string): Promise<void>;
  update(key: string, patch: IssuePatch): Promise<void>;
}

export type TaskState = (typeof TASK_STATES)[number];

/** Where the merge queue has a job. */
export type Landing =
  | 'moving'
  | 'paused'
  | 'undecided'
  | 'unverified'
  | 'failed'
  | 'landed';

export interface Task {
  projectId: string;
  key: string;
  url: string;
  state: TaskState;
  /**
   * Whether the merge queue landed finished work, null when it has no part in
   * it or a job that would tell was deleted.
   */
  landed: boolean | null;
  /**
   * The one the state comes from, then the newest ones; a review or an
   * automatic fix counts as the job it serves.
   */
  jobs: {
    id: string;
    title: string;
    state: JobState;
    reviewStatus: string | null;
    landing: Landing | null;
  }[];
  jobCount: number;
  lastActivityAt: number;
  /** Every stored link to the issue, newest first, to read its title with. */
  links: { issues: IssueSummary[] };
}

export interface TaskQuery {
  scope: readonly string[] | null;
  project?: string;
  state?: TaskState;
  q?: string;
  offset?: number;
  limit?: number;
}

export interface TaskPage {
  tasks: Task[];
  total: number;
  offset: number;
  counts: Record<TaskState, number>;
  truncated: boolean;
}

export type IssueProviderFactory = (
  project: Project
) => Promise<IssueProvider | null>;

export type IssueDeps = ServiceDeps & {
  projects: Services['projects'];
  settings: Services['settings'];
  audit: Services['audit'];
  provider: IssueProviderFactory;
};

export type ForgeRequest = (
  suffix: string,
  request?: import('#git/http.mjs').HostRequest & {
    /** A POST that only reads, such as a GraphQL query. */
    reads?: boolean;
    /** What a GitHub App token needs, when the path does not tell. */
    permissions?: Record<string, string>;
    /** Drops what is not wanted before the size of the answer is judged. */
    trim?: (body: unknown) => unknown;
    /** Told how many records there are in all, NaN when the host does not say. */
    counted?: (total: number) => void;
  }
) => Promise<any>;

export interface ForgeDeps {
  services: Pick<Services, 'git' | 'secrets' | 'settings'>;
  clock: import('#core/types.d.ts').Clock;
  paths: import('#core/types.d.ts').Paths;
  log: import('pino').Logger;
}
