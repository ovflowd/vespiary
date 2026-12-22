import type { z } from 'zod';

import type { Project, ServiceDeps, Services } from '../types.d.ts';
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
  hasComment(key: string, body: string): Promise<boolean>;
  comment(key: string, body: string): Promise<void>;
  update(key: string, patch: IssuePatch): Promise<void>;
}

export type IssueProviderFactory = (
  project: Project
) => Promise<IssueProvider | null>;

export type IssueDeps = ServiceDeps & {
  projects: Services['projects'];
  audit: Services['audit'];
  provider: IssueProviderFactory;
};

export type ForgeRequest = (
  suffix: string,
  request?: import('#git/http.mjs').HostRequest
) => Promise<any>;

export interface ForgeDeps {
  services: Pick<Services, 'git' | 'secrets' | 'settings'>;
  clock: import('#core/types.d.ts').Clock;
  paths: import('#core/types.d.ts').Paths;
  log: import('pino').Logger;
}
