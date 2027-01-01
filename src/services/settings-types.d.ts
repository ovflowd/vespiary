import type { Settings, SettingsSection } from '#config/types.d.ts';

export interface SettingsEntry {
  section: SettingsSection;
  value: any;
  /** 0 means never written (defaults). */
  version: number;
  updatedAt: number | null;
  updatedBy: string | null;
  /** Set when a newer version stored it: `value` holds the defaults. */
  unreadable?: true;
}

/** Cross-slice validation hook, e.g. providers refusing a role they cannot fill. Return a message (or throw) to reject. */
export type SettingsValidator = (
  section: SettingsSection,
  value: any,
  all: Settings,
  previous: Settings
) => string | void | Promise<string | void>;

export interface SettingsWriteOptions {
  by?: string | null;
  /** The person who writes, in their own dashboard session. */
  person?: string | null;
  /** Optimistic concurrency: `E_CONFLICT` when the section's version differs. */
  expectedVersion?: number | null;
  /** Swap the whole section instead of merging. */
  replace?: boolean;
  /**
   * What must hold of the change, told the parsed old and new values inside
   * the write, before anything is stored: it throws to refuse.
   */
  check?: (changes: SettingsChange[]) => Promise<void> | void;
  /**
   * Asks an owner for their passkey before the landing approval rule gets
   * looser. Without it such a write is refused.
   */
  confirmLoosening?: ConfirmLoosening;
}

/** The landing approval rule as it is and as a write would leave it. */
export interface LandingChange {
  before: Settings['landing'];
  after: Settings['landing'];
  /** Set for the rule of one project. */
  project?: { id: string | null; name: string };
  /** Set for a change of the rule of an existing project, which whoever
   * manages it may confirm. */
  ownRule?: boolean;
}

export type ConfirmLoosening = (
  change: LandingChange & { sentence: string }
) => Promise<void>;

/** A section as it is and as a write would leave it. */
export interface SettingsChange {
  section: SettingsSection;
  /** As it is stored, unparsed, when it cannot be read. */
  before: unknown;
  after: unknown;
}

export interface SettingsService {
  ruleRevisions(): Promise<Record<string, number>>;
  get<S extends SettingsSection>(section: S): Promise<Settings[S]>;
  getAll(): Promise<Settings>;
  entry(section: string): Promise<SettingsEntry>;
  entries(): Promise<SettingsEntry[]>;
  update(
    section: string,
    patch: unknown,
    options?: SettingsWriteOptions
  ): Promise<SettingsEntry>;
  updateMany(
    patches: Record<string, unknown>,
    options?: Omit<SettingsWriteOptions, 'expectedVersion'> & {
      versions?: Record<string, number | null | undefined>;
    }
  ): Promise<SettingsEntry[]>;
  /** What a write would change, without writing; `E_INVALID` as it would. */
  preview(
    section: string,
    patch: unknown,
    options?: { replace?: boolean }
  ): Promise<SettingsChange>;
  isWritten(section: string): Promise<boolean>;
  registerValidator(validator: SettingsValidator): () => void;
  defaults(): Settings;
  invalidate(): void;
}
