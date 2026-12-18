import { hash } from 'node:crypto';

import { conflict } from '#core/errors.mjs';

/**
 * Fingerprints the complete set independently of database row order.
 *
 * @param {string[]} ids - Matching job ids
 * @returns {string} The digest for a bulk confirmation
 */
export const jobDigest = ids => hash('sha256', JSON.stringify(ids.toSorted()));

/**
 * Checks the locked rows before any writes.
 *
 * @param {string[]} ids - Current job ids
 * @param {string} [expected] - The confirmed digest
 * @returns {void}
 */
export const checkJobs = (ids, expected) => {
  if (expected !== undefined && jobDigest(ids) !== expected) {
    throw conflict('matching jobs changed, confirm again');
  }
};
