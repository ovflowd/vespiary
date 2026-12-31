import type { BootstrapConfig } from '#config/types.d.ts';
import type { Paths, Secrets } from '#core/types.d.ts';
import type { RestoreBy } from '#services/backup-types.d.ts';
import type {
  AccessEnded,
  CredentialOffer,
  RightsKept,
  RunningKept,
  StoreUse,
  WorkHeld,
} from '#services/restore-types.d.ts';
import type { CopyReport } from '#store/types.d.ts';

export interface OfflineOptions {
  env: NodeJS.ProcessEnv;
  home?: string;
  configFile?: string;
}

/** A node whose daemon is stopped. */
export interface OfflineNode {
  config: BootstrapConfig;
  env: NodeJS.ProcessEnv;
  paths: Paths;
  nodeId: string;
  secrets: Secrets;
  /** Lets the next move, undo or restore in. */
  [Symbol.dispose]: () => void;
}

export type StoreSpec = BootstrapConfig['store'] & {
  /** What config.yaml holds for it: a URL, a path, a ref, or nothing. */
  written: string | null;
};

export interface ConfigChange {
  written: boolean;
  /** Why config.yaml was not written. */
  reason: string | null;
  before: string | null;
}

/** What `store-move.json` keeps of the last move, to undo it. */
export interface MoveRecord {
  at: number;
  from: BootstrapConfig['store']['driver'];
  to: { driver: BootstrapConfig['store']['driver']; written: string | null };
  /** The old SQLite database, as an encrypted backup. */
  kept: string | null;
  /** The old path of a SQLite database, which holds a note now. */
  path: string | null;
  /** The old database file, to tell it from another one at its path. */
  inode: { dev: number; ino: number } | null;
  config: ConfigChange;
  use: StoreUse;
}

export interface MoveOptions {
  to: string;
  cwd: string;
  check?: boolean;
  replaceOld?: boolean;
  membersStopped?: boolean;
  acceptUnreadable?: boolean;
}

export interface MoveResult {
  checked: boolean;
  from: string;
  to: string;
  copied: CopyReport;
  opened: number;
  unreadable: string[];
  kept: string | null;
  keptBytes: number | null;
  config: Omit<ConfigChange, 'before'> | null;
  members: string[];
}

export interface RestoreOptions {
  file: string;
  cwd: string;
  keepAccess?: boolean;
  discardCurrent?: boolean;
  acceptUnreadable?: boolean;
  membersStopped?: boolean;
  /** The key of the backup, where it was made with another one. */
  key?: Buffer;
  /** A backup from before they were encrypted, which cannot be checked. */
  plain?: boolean;
  /** What the file must still be. */
  sha256?: string;
  /**
   * Somebody said to keep the backup's credentials, which only a restore onto
   * an empty installation does.
   */
  keepCredentials?: boolean;
  /** Who asked on the dashboard, when the daemon applies it at its start. */
  dashboard?: RestoreBy;
  /**
   * Asked where the database in use holds nothing yet, with the settings of the
   * backup that run programs or decide who signs in. Rejects to stop.
   */
  askSettings: (names: string[]) => Promise<void>;
  /**
   * Asked with what the projects only the backup has would run; true keeps it.
   */
  askRunning: (lines: string[]) => Promise<boolean>;
  /**
   * Asked, where the installation is empty, with the credentials the backup
   * holds; only those returned as they were listed are kept.
   */
  askCredentials: (
    list: CredentialOffer[],
    people: PeopleAfter
  ) => Promise<CredentialOffer[]>;
}

export interface RestoreResult {
  into: string;
  copied: CopyReport;
  opened: number;
  unreadable: string[];
  /** The database as it was before the restore. */
  kept: string | null;
  access: AccessEnded | null;
  /** What waits for a person, as it may have run or been taken back since. */
  held: WorkHeld;
  /** Null where nothing could tell what was taken away since. */
  rights: RightsKept | null;
  /** Settings kept as they were in use, where the backup had others. */
  settings: string[];
  /** What only the backup has, which came back switched off. */
  running: RunningKept;
  /** The credentials of the backup that were kept. */
  credentials: CredentialOffer[];
}
