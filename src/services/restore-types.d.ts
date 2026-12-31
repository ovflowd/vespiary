import type { Row } from '#store/types.d.ts';

/** The rights in a database, which a restore keeps. */
export interface Rights {
  people: Row[];
  passkeys: Row[];
  groups: Row[];
  secrets: Row[];
}

export type AccessEnded = Record<'sessions' | 'tokens', number>;

/** What a restore holds for a person: approvals that were open or unused,
 * standing approvals, parked jobs, paused merge queues, stopped runner pools,
 * a cluster update under way, paused review loops and requests. */
export type WorkHeld = Record<
  | 'approvals'
  | 'standing'
  | 'jobs'
  | 'queues'
  | 'pools'
  | 'rollouts'
  | 'reviews'
  | 'requests',
  number
>;

/** What runs, reaches or approves in the database in use. */
export interface RunningState {
  projects: Map<string, Row>;
  /** `kv` rows that do not come from a backup. */
  rows: Row[];
  /** Its merge queues. */
  lanes: Row[];
  catalog: any;
  approvals: Row[];
  /** Its rows that use a stored credential, by table. */
  holders: Record<string, Row[]>;
  mappings: Row[];
  /** What it saw at the Git hosts, by table. */
  observed: Record<string, Row[]>;
  setup: Row | undefined;
  nodes: Row[];
  memories: Row[];
}

/** What is in use, as far as what runs is kept by it. */
export type RunningUse = RunningState & {
  settings: Map<string, Row>;
  secrets: Row[];
  inUse: boolean;
};

/** What came back switched off. */
export interface RunningKept {
  /** Projects only the backup has, their queues paused. */
  projects: string[];
  /** What of those would run, and stays off. */
  left: string[];
  /** MCP servers and skills only the backup has. */
  catalog: number;
  /** What came back without its credential, as only the backup had it. */
  bare: string[];
  /** Active notes only the backup has, archived. */
  memories: number;
  /** Stored credentials only the backup has, which did not come back. */
  secrets?: number;
}

/** What a restore keeps of the database in use. */
export type CurrentState = Rights &
  RunningState & {
    settings: Map<string, Row>;
    /** Whether it has a person or a job. */
    inUse: boolean;
    /** Running jobs. */
    running: number;
    /** Its owners, whole. */
    owners: Row[];
  };

export interface RightsKept {
  /** People removed since the backup, who got no rights back. */
  people: string[];
  /** Passkeys removed since the backup, which stay removed. */
  passkeys: string[];
}

/** What moves on when a daemon runs on a database. */
export interface StoreUse {
  /** The newest heartbeat of a node. */
  seen: number;
  /** The newest event. */
  events: number;
  /** The newest audit entry. */
  audit: number;
}
