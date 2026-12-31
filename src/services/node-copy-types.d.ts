import type { NodeInfo } from './types.d.ts';

/** A project in a node's copy of its primary. */
export interface CopiedProject {
  id: string;
  name: string;
}

/**
 * A job in that copy. One the node neither holds nor ran has no title, times
 * or `here`.
 */
export interface CopiedJob {
  id: string;
  projectId: string;
  title?: string;
  kind: string;
  state: string;
  priority: number;
  createdAt?: number;
  startedAt?: number | null;
  finishedAt?: number | null;
  here?: boolean;
}

export interface NodeCopy {
  projects: CopiedProject[];
  jobs: CopiedJob[];
  /** Whether projects or open jobs were left out. */
  cut: boolean;
}

export interface NodeCopiesService {
  /** What a node may keep of this primary's projects and jobs. */
  for(node: NodeInfo): Promise<NodeCopy>;
}
