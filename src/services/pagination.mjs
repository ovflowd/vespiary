import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from './constants.mjs';

/**
 * Bounds a caller's page size.
 *
 * @param {number | undefined} limit - The requested size
 * @param {number} [fallback] - The size when none (or a non-number) was asked
 * @param {number} [max] - The largest size allowed
 * @returns {number} An integer between 1 and `max`
 */
export const clampLimit = (
  limit,
  fallback = DEFAULT_LIST_LIMIT,
  max = MAX_LIST_LIMIT
) => {
  if (limit === undefined || !Number.isFinite(limit)) {
    return fallback;
  }

  return Math.max(1, Math.min(max, Math.floor(limit)));
};
