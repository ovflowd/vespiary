import { conflict } from '#core/errors.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */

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
