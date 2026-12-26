import assert from 'node:assert/strict';
import { it } from 'node:test';

import { expectedVersion } from '../revision.mjs';

/** @import { FastifyRequest } from 'fastify' */

/**
 * @param {string} [value] - If-Match header
 * @returns {FastifyRequest}
 */
const request = value =>
  /** @type {FastifyRequest} */ ({ headers: { 'if-match': value } });

it('rejects revisions with unmatched quotes or an unquoted weak tag', () => {
  for (const header of ['"3', '3"', 'W/3', 'W/"3', 'W/3"']) {
    assert.throws(() => expectedVersion(request(header)), /numeric revision/);
  }

  for (const header of ['"3"', '3', 'W/"3"']) {
    assert.equal(expectedVersion(request(header)), 3);
  }

  assert.equal(expectedVersion(request()), undefined);
});
