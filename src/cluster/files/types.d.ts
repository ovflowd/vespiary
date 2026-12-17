import type { Logger } from 'pino';

import type { Clock } from '#core/types.d.ts';

import type { FILE_MODES } from './constants.mjs';

export type FileMode = (typeof FILE_MODES)[number];

/** The `files` section of a node's own config: the ceiling of what it shares. */
export interface FilesConfig {
  roots: {
    name: string;
    path: string;
    mode: FileMode;
    maxFileBytes?: number;
  }[];
  /** Deny patterns added to the built-in ones. */
  deny: string[];
  limits: {
    maxFileBytes: number;
    maxBytesPerDay: number;
    inboxQuotaBytes: number;
  };
}

export interface FileShareOptions {
  config: FilesConfig;
  /** The user's home: `~` in roots, and never shareable itself. */
  home: string;
  /** Where drops are staged before they land. */
  stagingDir: string;
  /** The node's own JSONL log of what it served. */
  auditFile: string;
  /** Vespiary's home and config file: never served. */
  protectedPaths: string[];
  /** Whether an admin switched the `files` capability on for this node. */
  enabled(): Promise<boolean>;
  clock: Clock;
  log?: Pick<Logger, 'warn'>;
  platform?: NodeJS.Platform;
}

export interface SharedRoot {
  name: string;
  mode: FileMode;
  maxFileBytes: number;
  /** The resolved folder; null when it cannot be shared. */
  real: string | null;
  problem: string | null;
}

export interface FileEntry {
  path: string;
  type: 'file' | 'dir' | 'link' | 'other';
  size: number;
  mtime: number;
}

export type FileOp =
  | 'files.roots'
  | 'files.ls'
  | 'files.stat'
  | 'files.read'
  | 'files.write'
  | 'files.commit';

export type FileShare = {
  [Op in FileOp]: (params: any) => Promise<any>;
};

/** What an admin narrows on the primary. Never wider than the node allows. */
export interface FilesPolicy {
  /** Fetches from `read` roots: ask a human, or never. */
  readFetch: 'ask' | 'deny';
  /** Fetches from `outbox` roots: automatic, ask, or never. */
  outboxFetch: 'auto' | 'ask' | 'deny';
  /** Drops into `inbox` roots: ask, or never. */
  writes: 'ask' | 'deny';
  /** Roots the primary will not touch at all. */
  disabledRoots: string[];
}

/** A node with `files`, as the primary lists it. */
export interface NodeShare {
  id: string;
  name: string;
  platform: string | null;
  lastSeenAt: number;
  /** What the node shares; null when it could not be asked. */
  manifest: {
    enabled: boolean;
    platform: string;
    roots: Omit<SharedRoot, 'real'>[];
    limits: FilesConfig['limits'];
    usedToday: number;
  } | null;
  error: string | null;
  policy: FilesPolicy;
}

export interface ShareState {
  options: FileShareOptions;
  config: FilesConfig;
  platform: NodeJS.Platform;
  paths: typeof import('node:path').posix;
  clock: Clock;
  deny: string[];
  limits: FilesConfig['limits'];
  budget: { day: number; bytes: number };
  commits: Map<string, { at: number; result: Record<string, unknown> }>;
}

/** Asks one node a file op: itself, or a satellite over its tunnel. */
export type AskNode = (
  op: FileOp,
  params: Record<string, unknown>
) => Promise<any>;
