import { projectPolicy } from '#config/sections/git-policy.mjs';
import { invalid } from '#core/errors.mjs';

/**
 * Reject changes through generic project writes, including dropping old bases.
 * @param {Record<string, unknown> | undefined} next - Replacement overrides
 * @param {Record<string, unknown>} current - Existing overrides
 */
export function assertFrozenPolicy(next, current = {}) {
  if (
    next?.gitPolicy !== undefined &&
    !projectPolicy.safeParse(next.gitPolicy).success
  ) {
    throw invalid('Invalid Git policy');
  }
  for (const key of ['mergeQueue', 'land']) {
    if (next && JSON.stringify(next[key]) !== JSON.stringify(current[key])) {
      throw invalid('Merge queue settings are disabled');
    }
  }
}
