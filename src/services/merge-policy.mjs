import { invalid } from '#core/errors.mjs';

/**
 * Reject changes through generic project writes, including dropping old bases.
 * @param {Record<string, unknown> | undefined} next - Replacement overrides
 * @param {Record<string, unknown>} current - Existing overrides
 */
export function assertFrozenPolicy(next, current = {}) {
  for (const key of ['mergeQueue', 'land']) {
    if (next && JSON.stringify(next[key]) !== JSON.stringify(current[key])) {
      throw invalid('Merge queue settings are disabled');
    }
  }
}
