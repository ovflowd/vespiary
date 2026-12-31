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

/**
 * The account a leased job was to use ran out before the job started. The
 * queue holds the job without counting an attempt.
 */
export class AccountHoldError extends VespiaryError {
  /**
   * Creates the error with the E_CONFLICT code.
   *
   * @param {string} message - Why no account is free
   * @param {{ cause?: unknown }} [options] - The underlying error
   */
  constructor(message, options = {}) {
    super('E_CONFLICT', message, { cause: options.cause });
    this.name = 'AccountHoldError';
  }
}

/**
 * The node's clone of a project is damaged beyond repair. The queue holds the
 * job without counting an attempt.
 */
export class DamagedCloneError extends VespiaryError {
  /**
   * Creates the error with the E_UNAVAILABLE code.
   *
   * @param {string} message - What is damaged, and what the owner can do
   * @param {{ cause?: unknown }} [options] - The underlying error
   */
  constructor(message, options = {}) {
    super('E_UNAVAILABLE', message, { cause: options.cause });
    this.name = 'DamagedCloneError';
  }
}
