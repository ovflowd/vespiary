import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

import { z } from 'zod';

import { invalid, VespiaryError } from '#core/errors.mjs';

import { idCursor } from '../input-schemas.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import {QueueFilters} from './listing.mjs' */

const signingKey = randomBytes(32);

/**
 * @param {Buffer} payload - Filter digest and scheduling tuple
 * @returns {Buffer} Daemon authentication tag
 */
const sign = payload =>
  createHmac('sha256', signingKey).update(payload).digest();

/**
 * @param {string} cursor - Opaque queue position
 * @param {string} filter - Selection and caller scope
 * @returns {[number, number, number, number, string]} The scheduling tuple in ascending order
 */
const decodePosition = (cursor, filter) => {
  try {
    if (cursor.length <= 512 && /^[\w-]+$/u.test(cursor)) {
      const bytes = Buffer.from(cursor, 'base64url');
      const payload = bytes.subarray(32);
      if (
        bytes.length <= 32 ||
        bytes.toString('base64url') !== cursor ||
        !timingSafeEqual(bytes.subarray(0, 32), sign(payload))
      ) {
        throw invalid('Invalid signature');
      }
      const [, ...key] = z
        .tuple([
          z.literal(filter),
          z.int().min(0).max(2),
          z.int(),
          z.number(),
          z.int(),
          idCursor,
        ])
        .parse(JSON.parse(payload.toString()));
      return key;
    }
  } catch {
    // Invalid JSON, tuple or filter.
  }
  throw new VespiaryError(
    'E_INVALID_CONTINUATION',
    'Invalid queue cursor for these filters'
  );
};

/**
 * @param {QueueFilters} query - Caller filters
 * @param {string[]} states - Selected states
 * @param {string|null} projectId - Resolved project
 * @returns {{key: [] | ReturnType<typeof decodePosition>, encode: (last: Row) => string}} The key to seek past and encoder for the next page
 */
export const queueCursor = (query, states, projectId) => {
  const filter = createHash('sha256')
    .update(
      JSON.stringify([
        states.toSorted(),
        projectId,
        query.projectIds?.toSorted() ?? null,
        query.q ?? '',
        query.relation ?? '',
      ])
    )
    .digest('base64url');
  /** @type {[] | ReturnType<typeof decodePosition>} */
  const key = query.after ? decodePosition(query.after, filter) : [];
  /** @param {Row} last - Final row of a non-terminal page
   * @returns {string} Encoded scheduling position
   */
  const encode = last => {
    const payload = Buffer.from(
      JSON.stringify([
        filter,
        Number(last.bucket),
        -Number(last.priority),
        Number(last.rank),
        Number(last.created_at),
        last.id,
      ])
    );
    return Buffer.concat([sign(payload), payload]).toString('base64url');
  };
  return { key, encode };
};
