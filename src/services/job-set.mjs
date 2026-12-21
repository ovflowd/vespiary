import { hash } from 'node:crypto';

import { z } from 'zod';

import { conflict } from '#core/errors.mjs';

import {
  HISTORY_STATES,
  MAX_DELETE_IDS,
  MAX_JOB_SEARCH,
} from './constants.mjs';

export const bulkFields = {
  preview: z.literal(true).optional(),
  expected: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
};

export const removeSchema = z.union([
  z.strictObject({
    ...bulkFields,
    ids: z.array(z.string().min(1).max(100)).min(1).max(MAX_DELETE_IDS),
  }),
  // A filter delete needs `all: true`, so a client that sends an empty body
  // by mistake cannot wipe the whole history.
  z.strictObject({
    ...bulkFields,
    all: z.literal(true),
    q: z.string().trim().min(1).max(MAX_JOB_SEARCH).optional(),
    project: z.string().min(1).optional(),
    state: z
      .union([z.enum(HISTORY_STATES), z.array(z.enum(HISTORY_STATES)).min(1)])
      .optional(),
  }),
]);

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
