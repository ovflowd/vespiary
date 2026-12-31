import type { ConfirmOptions, Markup, Toast } from '../../types.d.ts';

/** A runner kind as GET /runners lists it: how its pools behave. */
export interface RunnerKind {
  id: string;
  title: string;
  experimental: boolean;
  shape: 'orchestrated' | 'standalone';
  /** Whether its pools may run on satellites (GitHub Actions). */
  satellites?: boolean;
  /** False while the runner settings keep it off (Codex). */
  enabled: boolean;
  minVersion: string;
  /** Whether its sessions may get Vespiary's MCP server. */
  mcp: boolean;
  /** What one slot is called: `slot`, `instance`, `runner`. */
  unit: string;
  /** What runs in a slot: `session`, `workflow job`. */
  work: string;
  liveStates: string[];
  endingActions: string[];
  restartLabel: string;
  restartForOptions: boolean;
  /** What ending live work does; `{n}` is how many slots hold it. */
  ending: string;
  /** Its secret, and whether a running pool reads a new one at restart. */
  secret: { label: string; readAtStart: boolean } | null;
  removal: string;
  shrinkResets: string | null;
  /**
   * Set on a kind the API does not list, for a pool that still has it: the
   * API refuses every action on it but removal.
   */
  unknown?: boolean;
}

/** A pool form's values: the pool's own fields and its kind's. */
export interface PoolDraft {
  kind: string;
  node: string;
  name: string;
  instances: string;
  label: string;
  mcp: boolean;
  /** The kind's options as the form holds them. */
  options: Record<string, any>;
  /** The kind's credential inputs; nothing is sent while they are empty. */
  credential: Record<string, string>;
}

/** What a kind's form fields get. */
export interface KindFieldsProps {
  draft: PoolDraft;
  /** Sets one option. */
  setOption: (key: string) => (value: any) => void;
  /** Sets one credential input. */
  setCredential: (key: string) => (value: string) => void;
  /** Sets one of the pool's own fields. */
  set: (key: keyof PoolDraft) => (value: any) => void;
  /** The pool being changed, or null while adding one. */
  pool: any | null;
  /** The kind as the API lists it, once the list has loaded. */
  kind: RunnerKind | undefined;
  errors: Record<string, string>;
}

/** A pool card's slots, and how to act on one. */
export interface UnitsProps {
  active?: boolean;
  check?: (slot: any) => Markup;
  pool: any;
  kind: RunnerKind;
  run: (action: string, slot?: number) => Promise<void>;
  reload: () => Promise<void>;
}

/**
 * What the dashboard shows for one runner kind: everything else about a
 * pool is the same for every kind. A kind without a view gets the generic
 * one (its slots and options as stored).
 */
export interface KindView {
  /** A short name for card titles. */
  label: string;
  /** What the add form says about the kind, under its picker. */
  hint: string;
  /** A note above the facts, such as what an experimental kind is. */
  Note?: (props: { pool: any; node?: string }) => Markup;
  /**
   * How the card names a pool's last error. By default it says the text
   * comes from the runner, the untrusted vendor process.
   */
  lastErrorTerm?: string;
  /** The kind's own facts, after the node and desired state. */
  facts: (pool: any) => [string, Markup][];
  /** The table of its slots, runners or instances. */
  Units: (props: UnitsProps) => Markup;
  /** What its pools ran, in the Logs tab of a pool's page. */
  History?: (props: { pool: any }) => Markup;
  /** What `vespiary runners logs` takes, for a kind without a history. */
  logTarget?: (pool: any) => string;
  /** The option values a form starts from, from a pool or the defaults. */
  options: (pool: any | null) => Record<string, any>;
  /** The credential inputs a form starts from; none are ever filled in. */
  credential: (pool: any | null) => Record<string, string>;
  /** The kind's fields: options and, if it takes one, its credential. */
  Fields: (props: KindFieldsProps) => Markup;
  /** The options to send, from the form. */
  toOptions: (draft: PoolDraft, pool: any | null) => Record<string, unknown>;
  /**
   * The secret to send from the credential inputs, or undefined to leave
   * it as it is.
   */
  toSecret: (draft: PoolDraft) => string | undefined;
  /** Whether the pool label is used (it names the runners somewhere). */
  usesLabel: boolean;
}

/** What saving a pool's changes reaches: the API, the user, the toasts. */
export interface SaveEffects {
  api: {
    put(path: string, body: unknown): Promise<unknown>;
    patch(path: string, body: unknown): Promise<unknown>;
  };
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  toast: (text: string, kind?: Toast['kind']) => void;
}
