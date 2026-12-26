/**
 * Words for a count that the view already displays verbatim.
 * @param {number} count - How many
 * @param {string} singular - Words for one
 * @param {string} [plural] - Words for other counts
 * @returns {string} The words without the count
 */
export const countWords = (count, singular, plural = `${singular}s`) =>
  count === 1 ? singular : plural;
