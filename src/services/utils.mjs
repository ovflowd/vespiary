/** Escapes literal text for a SQL LIKE clause that uses backslash as its escape.
 * @param {string} text - Literal text to match
 * @returns {string} The text with wildcards and backslashes escaped.
 */
export const escapeLike = text => text.replaceAll(/[\\%_]/g, '\\$&');
