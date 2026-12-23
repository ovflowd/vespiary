/** Compares names as people read them: numbers by value. */
const NATURAL = new Intl.Collator('en', { numeric: true });

/** The most names a line lists. */
const SHOWN = 6;

/**
 * Node names on one line. A name that starts like the one before it, up to
 * its last hyphen, only shows how it ends.
 *
 * @param {string[]} names - The names, in any order
 * @returns {string} e.g. `build-1, -2, -3`
 */
export const nodeNames = names => {
  const sorted = [...new Set(names)].toSorted(NATURAL.compare);
  const shown = sorted.length > SHOWN + 1 ? sorted.slice(0, SHOWN) : sorted;
  const parts = shown.map((name, index) => {
    const cut = name.lastIndexOf('-');
    const before = shown[index - 1];
    return cut > 0 &&
      before?.lastIndexOf('-') === cut &&
      before.startsWith(name.slice(0, cut))
      ? name.slice(cut)
      : name;
  });
  const more = sorted.length - shown.length;
  return parts.join(', ') + (more > 0 ? ` and ${more} more` : '');
};
