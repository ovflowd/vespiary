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
  /**
   * What waits for a person on the node: drops before they land, fetches
   * from `read` roots before they are served. Drops when left out.
   */
  confirm?: { drops: boolean; fetches: boolean };
}

export interface FileShareOptions {
  config: FilesConfig;
  /** The user's home: `~` in roots, and never shareable itself. */
  home: string;
  /** Where drops are staged before they land. */
  stagingDir: string;
  /** Where drops and fetches wait for the person on the node. */
  heldDir: string;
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
  /** Keep drops for a satellite that is asleep, and send them when it is back. */
  queueWhileAsleep: boolean;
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
  /** Notify the local dashboard when a file starts waiting. */
  onHold?(): Promise<void>;
  options: FileShareOptions;
  config: FilesConfig;
  platform: NodeJS.Platform;
  paths: typeof import('node:path').posix;
  clock: Clock;
  deny: string[];
  limits: FilesConfig['limits'];
  budget: { day: number; bytes: number };
  commits: Map<
    string,
    { at: number; result: Promise<Record<string, unknown>> }
  >;
  /**
   * Fetches waiting for, or allowed by, the person on the node. Kept in the
   * daemon's memory only: a file would be one a job running as the daemon's
   * user could write.
   */
  fetchHolds: Map<string, Hold>;
  /**
   * Held drops this daemon claimed for a decision: a claimed record that is
   * not here was left by a daemon that stopped mid-decision.
   */
  claims: Set<string>;
  /** The drop being held, so two drops never pass the quota together. */
  holding: ReturnType<typeof import('#core/schedule.mjs').createKeyedLocks>;
  confirm: { drops: boolean; fetches: boolean };
}

/** A drop or a fetch waiting for the person on the node. */
export interface Hold {
  id: string;
  kind: 'drop' | 'fetch';
  root: string;
  /** The drop's name, or the fetched file's path in the root. */
  path: string;
  size: number;
  /** The drop's sha256; null for a fetch. */
  sha256: string | null;
  /** A fetch's file as it was when asked: allowed only while unchanged. */
  mtime: number | null;
  at: number;
  /** When an allowed fetch stops being allowed; null while it waits. */
  allowedUntil: number | null;
}

/** The person on the node's side of its holds. */
export interface FileHolds {
  list(): Promise<Hold[]>;
  accept(id: string): Promise<Record<string, unknown>>;
  reject(id: string): Promise<Hold>;
}

/** A drop the primary keeps for a node that is asleep or offline. */
export interface QueuedDrop {
  id: string;
  node: string;
  root: string;
  name: string;
  size: number;
  sha256: string;
  /** Who asked for it: checked again, and audited, when it is delivered. */
  by: Requester;
  /** Who sent the file in the dashboard chat: it goes when they are removed. */
  uploader?: string | null;
  /** The member that holds its bytes: the only one that sends it. */
  member: string;
  queuedAt: number;
  expiresAt: number;
  /** When its member started sending it; null while it waits. */
  sendingAt: number | null;
}

/** Who queued a drop, enough to tell later whether they still may. */
export interface Requester {
  actor: string;
  via: string;
  /** The API token it came with, if any. */
  tokenId?: string | null;
  /** That token's scope: an orchestrator's token is replaced on restart. */
  scope?: string | null;
  /** The person whose dashboard session it came from. */
  personId?: string | null;
}

/** Asks one node a file op: itself, or a satellite over its tunnel. */
export type AskNode = (
  op: FileOp,
  params: Record<string, unknown>
) => Promise<any>;
