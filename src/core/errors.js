export const ERROR_STATUS = Object.freeze({
  E_INVALID: 400,
  E_UNAUTHENTICATED: 401,
  E_FORBIDDEN: 403,
  E_NOT_FOUND: 404,
  E_CONFLICT: 409,
  E_RATE_LIMITED: 429,
  E_INTERNAL: 500,
  E_UNAVAILABLE: 503,
});

/** @typedef {keyof typeof ERROR_STATUS} ErrorCode */

export class VespiaryError extends Error {
  /**
   * @param {ErrorCode} code
   * @param {string} message
   * @param {{ details?: unknown, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "VespiaryError";
    this.code = code;
    this.status = ERROR_STATUS[code] ?? 500;
    this.details = options.details;
  }

  toJSON() {
    return { code: this.code, message: this.message, ...(this.details === undefined ? {} : { details: this.details }) };
  }
}

/**
 * @param {unknown} error
 * @returns {error is VespiaryError}
 */
export function isVespiaryError(error) {
  return error instanceof VespiaryError;
}

/** @param {string} message @param {unknown} [details] */
export const invalid = (message, details) => new VespiaryError("E_INVALID", message, { details });
/** @param {string} message */
export const notFound = (message) => new VespiaryError("E_NOT_FOUND", message);
/** @param {string} message @param {unknown} [details] */
export const conflict = (message, details) => new VespiaryError("E_CONFLICT", message, { details });
/** @param {string} message */
export const forbidden = (message) => new VespiaryError("E_FORBIDDEN", message);
/** @param {string} message */
export const unauthenticated = (message) => new VespiaryError("E_UNAUTHENTICATED", message);
/** @param {string} message @param {unknown} [cause] */
export const unavailable = (message, cause) => new VespiaryError("E_UNAVAILABLE", message, { cause });
