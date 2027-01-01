/** The switches of a token, as the server's catalogue has them. */

/** One switch of a token, as `GET /tokens/access` says it. */
export interface SwitchBox {
  /** What its person must hold one of; without any, anybody may tick it. */
  perms?: readonly string[];
  server?: boolean;
  /** It counts only where held in every project. */
  everywhere?: boolean;
  /** Boxes that must be on beside it. */
  needs?: readonly string[];
  /** Boxes any of which keeps it on. */
  heldOnBy?: readonly string[];
}

/** One row of switches. */
export interface SwitchRow {
  group: 'work' | 'records' | 'server' | 'careful';
  id: string;
  name: string;
  help: string;
  read?: SwitchBox;
  write?: SwitchBox;
}

/** What `GET /tokens/access` answers. */
export interface TokenSwitches {
  rows: SwitchRow[];
  /** What a new token starts with. */
  defaults: string[];
  /** What the caller can turn on. */
  held: string[];
  /** Whether they may give everything an owner can do. */
  owner: boolean;
}
