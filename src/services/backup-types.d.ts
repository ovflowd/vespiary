import type { FileHandle } from 'node:fs/promises';
import type { Readable } from 'node:stream';

import type { BackupEntry } from '#store/types.d.ts';

import type {
  AccessEnded,
  CredentialOffer,
  WorkHeld,
} from './restore-types.d.ts';

export interface BackupService {
  readonly failedAt: number | null;
  lastAt(): Promise<number | null>;
  create(): Promise<StoreBackup>;
  add(): Promise<BackupEntry>;
  status(): Promise<BackupStatus>;
  list(query: { limit: number; cursor?: string }): Promise<BackupPage>;
  read(id: string): Promise<StoreBackup & { entry: BackupEntry }>;
  upload(
    source: Readable,
    options: { key?: string; maxBytes: number; size?: number }
  ): Promise<BackupEntry & { sha256: string }>;
  showKey(): Promise<{ id: string; key: string }>;
  changeKey(): Promise<{ id: string }>;
  noteRestore(outcome: RestoreOutcome): Promise<void>;
  offerCredentials(request: {
    id: string;
    key?: string;
    by: RestoreBy;
    sessionKey?: string;
  }): Promise<CredentialsOffered | null>;
  requestRestore(request: {
    id: string;
    key?: string;
    by: RestoreBy;
    sessionKey?: string;
    /** The digest of the list of credentials that the owner accepted. */
    keepCredentials?: string;
  }): Promise<{
    id: string;
    sha256: string;
    madeAt: number;
    expiresAt: number;
  }>;
}

/** A copy of the store, deleted from disk and open for reading. */
export interface StoreBackup {
  /** The copy; whoever reads it closes it. */
  handle: FileHandle;
  size: number;
  sha256: string;
}

/** Who asked for a restore from the dashboard. */
export interface RestoreBy {
  actor: string;
  personId: string | null;
}

/** What an owner is asked before their upload is restored. */
export interface CredentialsOffered {
  /** Of the file the list was read from. */
  sha256: string;
  /** Of the list, which the answer names. */
  list: string;
  credentials: CredentialOffer[];
  /** The backup's other people, who come back without any right. */
  people: string[];
}

/** A restore that the next start of the daemon applies. */
export interface PendingRestore {
  id: string;
  /** Of the file that was verified. */
  sha256: string;
  /** Only a key that was typed: the server's own is read at the start. */
  key?: string;
  by: RestoreBy;
  /** The credentials the owner said to keep, as they were shown to them. */
  keep?: CredentialOffer[];
  expiresAt: number;
}

/** How the last restore from the dashboard ended. */
export interface RestoreOutcome {
  at: number;
  ok: boolean;
  id: string | null;
  sha256: string | null;
  by: RestoreBy | null;
  /** Why it failed. */
  error: string | null;
  /** What came back without, or switched off; null where it failed. */
  report: RestoreReport | null;
}

/** What a restore from the dashboard did that an owner has to look at. */
export interface RestoreReport {
  /** Accounts, profiles, file remotes and runner pools only the backup had. */
  withoutCredential: string[];
  /** Credentials of the backup that the owner kept, with where they go. */
  credentialsKept: string[];
  /** Stored credentials only the backup had, which did not come back. */
  credentialsNotBack: number;
  /** Projects only the backup had, their merge queues paused. */
  projects: string[];
  /** What of those would run or push, and stays off. */
  switchedOff: string[];
  mcpAndSkills: number;
  archivedMemories: number;
  /** Settings kept as they were in use, dotted. */
  settings: string[];
  removedPeople: string[];
  removedPasskeys: string[];
  held: WorkHeld;
  ended: AccessEnded | null;
}

export interface BackupStatus {
  lastAt: number | null;
  failedAt: number | null;
  key: { id: string; createdAt: number; shownAt: number | null } | null;
  restore: RestoreOutcome | null;
}

export interface BackupPage {
  backups: (BackupEntry & { current: boolean })[];
  next: string | null;
}
