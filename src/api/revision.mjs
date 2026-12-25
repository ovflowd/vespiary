import { invalid } from '#core/errors.mjs';

/** @import { FastifyRequest } from 'fastify' */

const IF_MATCH = /^(?:(?:W\/)?"(\d+)"|(\d+))$/;

/**
 * Reads the expected revision from `If-Match`: `"3"`, `W/"3"` or
 * `3` all mean 3.
 *
 * @param {FastifyRequest} request - The request
 * @returns {number | undefined} The revision, or undefined without the header
 * (no concurrency check)
 */
export const expectedVersion = request => {
  const header = request.headers['if-match'];

  if (header === undefined) {
    return undefined;
  }

  const match = IF_MATCH.exec(String(header).trim());

  if (!match) {
    throw invalid('If-Match must be a numeric revision, e.g. "3"');
  }

  return Number(match[1] ?? match[2]);
};
