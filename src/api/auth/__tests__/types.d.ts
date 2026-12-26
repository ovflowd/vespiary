export interface TestSessionOptions {
  /** The fake passkey held by the session. */
  credentialId: string;
  /** Existing person who owns the passkey. */
  personId: string;
  /** Label that appears in audits and lists. */
  userLabel: string;
  /** Fixture key bytes when a case needs a particular credential value. */
  publicKey?: Uint8Array<ArrayBuffer>;
  /** Session lifetime in milliseconds, defaulting to one hour. */
  ttlMs?: number;
}
