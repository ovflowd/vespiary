/**
 * Reserves a heading ID and remembers where to start searching on a repeat.
 * @param {Map<string, number>} used - Emitted IDs and the next suffix to try
 * @param {string} base - Preferred ID
 * @param {number} firstSuffix - First suffix for this renderer's heading links
 * @returns {string} A unique heading ID
 */
export const uniqueHeadingId = (used, base, firstSuffix) => {
  let suffix = used.get(base) ?? firstSuffix;
  let id = base;
  while (used.has(id)) {
    id = `${base}-${suffix++}`;
  }
  used.set(base, suffix);
  if (id !== base) {
    used.set(id, firstSuffix);
  }
  return id;
};
