import { ERROR_STATUS } from './constants.mjs';

/** @typedef {keyof typeof ERROR_STATUS} ErrorCode */

/**
 * An error with a stable code, which the API maps to an HTTP status and
 * serializes without its stack.
 */
export class VespiaryError extends Error {
  /**
   * Creates an error with a stable code.
   *
   * @param {ErrorCode} code - The stable error code
   * @param {string} message - What went wrong, for people
   * @param {{ details?: unknown, cause?: unknown }} [options] - Data for the
   * client and the underlying error
   */
  constructor(code, message, options = {}) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause }
    );
    this.name = 'VespiaryError';
    this.code = code;
    this.status = ERROR_STATUS[code] ?? 500;
    this.details = options.details;
  }

  /**
   * The error as API responses carry it.
   *
   * @returns {{ code: ErrorCode, message: string, details?: unknown }} The
   * code, the message and any details
   */
  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

/**
 * Narrows an unknown thrown value to a `VespiaryError`.
 *
 * @param {unknown} error - The thrown value
 * @returns {error is VespiaryError} True for a `VespiaryError`
 */
export const isVespiaryError = error => error instanceof VespiaryError;

/**
 * The error code an API answer named, when it is one Vespiary knows, so a
 * client rebuilds the same error the server threw.
 *
 * @param {unknown} code - The `code` field of an error body
 * @returns {ErrorCode | undefined} The code, or undefined for an unknown one
 */
export const knownErrorCode = code =>
  typeof code === 'string' && code in ERROR_STATUS
    ? /** @type {ErrorCode} */ (code)
    : undefined;

/**
 * Tells whether `error` is a `VespiaryError` with the given code.
 *
 * @param {unknown} error - Anything thrown
 * @param {ErrorCode} code - Expected error code, such as `E_NOT_FOUND`
 * @returns {boolean} True for a `VespiaryError` carrying `code`
 */
export const hasErrorCode = (error, code) =>
  isVespiaryError(error) && error.code === code;

/**
 * An `E_INVALID` error, for input that fails validation.
 *
 * @param {string} message - What is wrong with the input
 * @param {unknown} [details] - Machine-readable details, such as the field
 * @param {unknown} [cause] - The underlying error, such as a parse failure
 * @returns {VespiaryError} The error to throw
 */
export const invalid = (message, details, cause) =>
  new VespiaryError('E_INVALID', message, { details, cause });

/**
 * An `E_NOT_FOUND` error.
 *
 * @param {string} message - What was not found
 * @returns {VespiaryError} The error to throw
 */
export const notFound = message => new VespiaryError('E_NOT_FOUND', message);

/**
 * An `E_CONFLICT` error, for a change the current state does not allow.
 *
 * @param {string} message - What conflicts
 * @param {unknown} [details] - Machine-readable details, such as the state
 * @param {unknown} [cause] - The underlying error
 * @returns {VespiaryError} The error to throw
 */
export const conflict = (message, details, cause) =>
  new VespiaryError('E_CONFLICT', message, { details, cause });

/**
 * An `E_FORBIDDEN` error, for a caller without the needed role or scope.
 *
 * @param {string} message - What the caller may not do
 * @param {unknown} [cause] - The underlying error, such as a refused request
 * @returns {VespiaryError} The error to throw
 */
export const forbidden = (message, cause) =>
  new VespiaryError('E_FORBIDDEN', message, { cause });

/**
 * An `E_UNAUTHENTICATED` error, for a request without valid credentials.
 *
 * @param {string} message - Why the credentials were refused
 * @returns {VespiaryError} The error to throw
 */
export const unauthenticated = message =>
  new VespiaryError('E_UNAUTHENTICATED', message);

/**
 * What a server says of a bearer token it will not take: unknown, revoked or
 * expired. A satellite stops its jobs on it, against primaries of any version,
 * so the text stays.
 */
export const TOKEN_REFUSED = 'invalid or expired token';

/**
 * Whether a server refused the token itself. Other `E_UNAUTHENTICATED` errors,
 * such as for a request whose token a proxy dropped, say nothing of it.
 *
 * @param {unknown} error - Anything thrown
 * @returns {boolean} True for a refusal of the token
 */
export const isTokenRefusal = error =>
  isVespiaryError(error) &&
  error.code === 'E_UNAUTHENTICATED' &&
  error.message === TOKEN_REFUSED;

/**
 * An `E_UNAVAILABLE` error, for a dependency that cannot be reached.
 *
 * @param {string} message - What is unavailable
 * @param {unknown} [cause] - The underlying error
 * @returns {VespiaryError} The error to throw
 */
export const unavailable = (message, cause) =>
  new VespiaryError('E_UNAVAILABLE', message, { cause });
