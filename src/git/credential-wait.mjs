import { isVespiaryError, VespiaryError } from '#core/errors.mjs';

export const CREDENTIAL_RETRY_MS = 30_000;

/**
 * Carry the reason to wait through a satellite grant response without
 * interpreting any text the Git host, CLI or job supplied.
 * @param {string} message - Safe diagnostic
 * @returns {VespiaryError} A missing transport credential
 */
export const credentialWait = message =>
  new VespiaryError('E_UNAVAILABLE', message, {
    details: { gitCredential: true },
  });

/**
 * @param {unknown} error - Grant or transport failure
 * @returns {boolean} Whether the credential must be obtained again
 */
export const needsCredential = error =>
  isVespiaryError(error) &&
  error.code === 'E_UNAVAILABLE' &&
  /** @type {any} */ (error.details)?.gitCredential === true;
