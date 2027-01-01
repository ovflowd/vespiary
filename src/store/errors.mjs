import { conflict, hasErrorCode, VespiaryError } from '#core/errors.mjs';

/**
 * A unique-key violation that a check-then-insert lost to a concurrent
 * writer: a conflict, not an internal error.
 *
 * @param {string} key - The constraint or column list named by the driver
 * @param {unknown} cause - The driver's error
 * @returns {VespiaryError} An `E_CONFLICT` error
 */
export const duplicateKey = (key, cause) =>
  conflict(`conflicts with an existing row (${key})`, undefined, cause);

/**
 * The database cannot be asked now, but may answer later without anybody's
 * help. The message is for API answers, so it leaves the reason to the cause,
 * which can name hosts.
 */
export class StoreAway extends VespiaryError {
  /**
   * Creates the error.
   *
   * @param {unknown} cause - What the driver said
   * @param {string} [message] - What the caller reads
   */
  constructor(
    cause,
    message = 'the database is not available right now, try again later'
  ) {
    super('E_UNAVAILABLE', message, { cause, details: { reason: 'store' } });
  }
}

/**
 * Whether a call failed only because the database is away, also that of the
 * primary: a satellite gets the error over the network.
 *
 * @param {unknown} error - What the call failed with
 * @returns {boolean} True when the same call can work later
 */
export const isStoreAway = error =>
  hasErrorCode(error, 'E_UNAVAILABLE') &&
  /** @type {any} */ (error).details?.reason === 'store';

/** The answer to a COMMIT got lost, so the change may have been saved. */
export class CommitUnknown extends StoreAway {
  /**
   * Creates the error.
   *
   * @param {StoreAway} away - What the COMMIT failed with
   */
  constructor({ cause }) {
    super(
      cause,
      'the database did not say whether it saved the change: look before you try again'
    );
  }
}

/** What Node says of a certificate that it does not trust. */
const UNTRUSTED = /^(?:SELF_SIGNED|DEPTH_ZERO|UNABLE_TO)_/;

/**
 * Why the store failed, for the log and the command line: a host with two
 * addresses gives an error without a message.
 *
 * @param {unknown} error - What a statement failed with
 * @returns {string} The reason
 */
export const storeReason = error => {
  const { code, message, cause } =
    /** @type {{ code?: string, message?: string, cause?: unknown }} */ (error);

  if (error instanceof StoreAway) {
    return storeReason(cause);
  }

  return UNTRUSTED.test(code ?? '')
    ? `${message}: name the authority of the database's certificate with sslrootcert=/path in store.url`
    : message || code || String(error);
};
