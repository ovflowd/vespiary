/**
 * Collapses every run of whitespace, newlines included, into one space.
 *
 * @param {string} text - Text over any number of lines
 * @returns {string} The text on one line, trimmed
 */
export const collapseWhitespace = text => text.replaceAll(/\s+/g, ' ').trim();

/**
 * Cuts text to `limit` characters, the last one an ellipsis.
 *
 * @param {string} text - Text to shorten
 * @param {number} limit - Longest result
 * @returns {string} The text, cut when longer than `limit`
 */
export const truncate = (text, limit) =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

/**
 * Names by id, for showing references to projects, people or accounts.
 *
 * @param {Array<{ id: string, name: string }>} items - Entities with a name
 * @returns {Map<string, string>} Id → name
 */
export const namesById = items =>
  new Map(items.map(item => [item.id, item.name]));
