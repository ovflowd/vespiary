import { createHash } from 'node:crypto';

import { z } from 'zod';

import { invalid } from '#core/errors.mjs';

import { idCursor } from '../utils.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import {QueueFilters} from './manage.mjs' */

/**
 * @param {string} cursor - Opaque queue position
 * @param {string} filter - Selection and caller scope
 * @returns The scheduling tuple in ascending order
 */
const decodePosition = (cursor, filter) => {
  try {
    if (cursor.length <= 512 && /^[\w-]+$/u.test(cursor)) {
      const [, ...key] = z
        .tuple([
          z.literal(filter),
          z.int().min(0).max(2),
          z.int(),
          z.number(),
          z.int(),
          idCursor,
        ])
        .parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
      return key;
    }
  } catch {
    // Invalid JSON, tuple or filter.
  }
  throw invalid('Invalid queue cursor for these filters');
};

/**
 * @param {QueueFilters} query - Caller filters
 * @param {string[]} states - Selected states
 * @param {string|null} projectId - Resolved project
 * @returns The key to seek past and encoder for the next page
 */
export const queueCursor = (query, states, projectId) => {
  const filter = createHash('sha256')
    .update(
      JSON.stringify([
        states.toSorted(),
        projectId,
        query.projectIds?.toSorted() ?? null,
        query.q ?? '',
      ])
    )
    .digest('base64url');
  const key = query.after ? decodePosition(query.after, filter) : [];
  /** @param {Row} last - Final row of a non-terminal page
   * @returns Encoded scheduling position
   */
  const encode = last =>
    Buffer.from(
      JSON.stringify([
        filter,
        Number(last.bucket),
        -Number(last.priority),
        Number(last.rank),
        Number(last.created_at),
        last.id,
      ])
    ).toString('base64url');
  return { key, encode };
};
