/**
 * Picks a level's entry of a per-level table; a table shorter than the levels
 * repeats its last entry.
 *
 * @template T
 * @param {T[]} values - One entry per level
 * @param {number} level - The level's index
 * @returns {T} The level's entry
 */
export const byLevel = (values, level) =>
  /** @type {T} */ (values[Math.min(level, values.length - 1)]);
