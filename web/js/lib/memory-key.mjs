/** Ignore whitespace and casing differences between copies.
 * @param {string} body - Reference text
 */
export const memoryKey = body =>
  body.trim().replaceAll(/\s+/g, ' ').toLowerCase();
