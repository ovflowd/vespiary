import type { AnswerKind } from './approval-kinds.mjs';

/** Presentation settings for an approval notice. */
export interface ApprovalNoticeOptions {
  /** Time zone used in the expiry text. */
  timezone: string;
  /** Current time: a deadline on another day shows its date. */
  now: number;
  /** Whether the notice is private. */
  inDm: boolean;
  /** The kinds a private message can approve; all of them when left out. */
  inDmKinds?: readonly AnswerKind[];
  /** Whether a channel has a group, where every kind can be answered. */
  grouped?: boolean;
  /** Whether reactions can answer the notice. */
  reactions: boolean;
  /** Where to approve one that needs a passkey. */
  passkeyAt?: string;
}

/** Options for starting a platform pairing. */
export interface PairingOptions {
  /** Phone number for a pairing code, when supplied. */
  phone?: string | null;
}
