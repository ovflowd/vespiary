/** Presentation settings for an approval notice. */
export interface ApprovalNoticeOptions {
  /** Time zone used in the expiry text. */
  timezone: string;
  /** Whether the notice is private. */
  inDm: boolean;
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
