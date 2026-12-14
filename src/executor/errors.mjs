import { VespiaryError } from '#core/errors.mjs';

/**
 * An error a job cannot recover from by retrying (bad project, missing
 * branch, ...).
 */
export class PermanentJobError extends VespiaryError {
  /**
   * Creates the error with the E_INVALID code, so the queue fails the job
   * without a retry.
   *
   * @param {string} message - What makes the job impossible to run
   * @param {{ cause?: unknown }} [options] - The underlying error
   */
  constructor(message, options = {}) {
    super('E_INVALID', message, { cause: options.cause });
    this.name = 'PermanentJobError';
  }
}
