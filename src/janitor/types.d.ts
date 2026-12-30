import type { CommandResult, Paths } from '#core/types.d.ts';
import type { Services } from '#services/types.d.ts';

import type { LEVELS } from './constants.mjs';

export type DiskLevel = (typeof LEVELS)[number];

/** A level's index in `LEVELS`. */
export type LevelIndex = 0 | 1 | 2;

/** Runs one command; `env` adds to the runner's own environment. */
export type CommandRunner = (
  args: string[],
  options?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }
) => Promise<CommandResult>;

export interface DiskUsage {
  usedPct: number;
  freeBytes: number;
}

export interface JanitorAction {
  what: string;
  path: string;
  bytes: number;
  /** True only when the action ran (apply mode) and succeeded. */
  done: boolean;
  note: string;
}

export interface PrunedRows {
  events: number | null;
  samples: number | null;
  audit: number | null;
  tunnelSessions?: number | null;
  checkHistory?: number | null;
}

export interface JanitorReport {
  at: number;
  nodeId: string;
  apply: boolean;
  level: DiskLevel;
  disk: { path: string; usedPct: number; freeBytes: number };
  ranFull: boolean;
  lastFullAt: number | null;
  actions: JanitorAction[];
  /** Bytes freed (apply) or that would be freed (dry run), estimated. */
  reclaimableBytes: number;
  pruned: PrunedRows | null;
  alert: string;
}

export interface JanitorDeps {
  git: CommandRunner;
  docker: CommandRunner;
  busyPaths: () => Promise<Set<string>>;
  diskUsage: (path: string) => Promise<DiskUsage>;
}

/** What one cleaning step knows about the pass it runs in. */
export interface JanitorPass {
  services: Services;
  paths: Paths;
  now: number;
  apply: boolean;
  level: LevelIndex;
  /** Paths some process uses: never deleted. */
  busy: Set<string>;
  /**
   * The node is a satellite: its own store holds none of the jobs it ran, so a
   * job missing from it was not deleted from the history.
   */
  satellite: boolean;
  /** Jobs run as a separate agent user. */
  isolated: boolean;
  /** How long a worktree or scratch directory must sit untouched. */
  idleMs: number;
  retentionDays: number;
  /** How long files fetched from nodes are kept, capped for the level. */
  nodeFilesDays: number;
  /** Adds an action to the report; `done` only counts in apply mode. */
  record: (action: JanitorAction) => void;
}
