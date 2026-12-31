/** A distribution Vespiary sets PostgreSQL up on. */
export type LinuxFamily = 'debian' | 'arch';

/** The PostgreSQL server of this machine. */
export interface ServerState {
  family: LinuxFamily;
  installed: boolean;
  /** Has data: somebody set it up, so it is not Vespiary's to change. */
  initialized: boolean;
  answering: boolean;
}

/** What a server has of Vespiary's role and database. */
export interface DatabaseState {
  version: number;
  trusted: boolean;
  role: 'weak' | 'strong' | null;
  owner: string | null;
}

export interface SetupStep {
  argv: string[];
}
