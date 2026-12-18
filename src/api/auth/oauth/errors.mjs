/**
 * An error in OAuth's own shape (RFC 6749 §5.2): `error`, a code clients
 * act on, and `error_description` for people.
 */
export class OAuthError extends Error {
  /**
   * @param {string} error - The OAuth error code
   * @param {string} description - What went wrong
   * @param {number} [status] - The HTTP status (400 unless said)
   */
  constructor(error, description, status = 400) {
    super(description);
    this.name = 'OAuthError';
    this.error = error;
    this.status = status;
  }
}

/**
 * Whether a value is an OAuth error.
 *
 * @param {unknown} error - The thrown value
 * @returns {error is OAuthError} True for an OAuthError
 */
export const isOAuthError = error => error instanceof OAuthError;
