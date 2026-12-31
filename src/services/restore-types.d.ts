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
 * standing approvals, parked jobs, paused merge queues, stopped runner pools
 * and a cluster update under way. */
export type WorkHeld = Record<
  'approvals' | 'standing' | 'jobs' | 'queues' | 'pools' | 'rollouts',
  number
>;

/** What a restore keeps of the database in use, which has a person or a job. */
export type CurrentState = Rights & {
  settings: Map<string, Row>;
  inUse: boolean;
};

export interface RightsKept {
  /** People removed since the backup, who got no rights back. */
  people: string[];
  /** Passkeys removed since the backup, which stay removed. */
  passkeys: string[];
  /** Stored credentials deleted since the backup, which are back. */
  secrets: number;
}
