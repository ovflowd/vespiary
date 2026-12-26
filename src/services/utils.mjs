/** Escapes literal text for a SQL LIKE clause that uses backslash as its escape.
 * @param {string} text - Literal text to match
 */
export const escapeLike = text => text.replaceAll(/[\\%_]/g, '\\$&');
