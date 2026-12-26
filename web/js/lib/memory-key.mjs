/** Ignore whitespace and casing differences between copies.
 * @param {string} body - Reference text
 * @returns {string} The normalized memory text used to match duplicate entries.
 */
export const memoryKey = body =>
  body.trim().replaceAll(/\s+/g, ' ').toLowerCase();
