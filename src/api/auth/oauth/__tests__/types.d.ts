export interface OAuthTestConsent {
  /** Browser session that submits the form. */
  as?: string;
  /** Decision to submit, defaulting to approval. */
  decision?: string;
  /** Requested grant role, defaulting to operator. */
  role?: string;
  fields?: Record<string, string>;
  legacy?: boolean;
}
